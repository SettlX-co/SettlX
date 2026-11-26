# Reserve custody runbook

Custody v2 for the SettlX rail reserves on Sepolia and Stellar testnet. This covers who holds which key, the co-signer host, the limits, what guardians do, the one-time cut-over, the cleanup, the quarterly drill, every monitor page, and what operators must know.

Code this runbook describes:

- SettlX `services/cosigner/`: the co-signer and its monitor.
- SettlX `services/deal-engine/src/rails/reserves/`: the vault drivers, `custody:stellar:deploy`, `custody:check`, `custody:migrate`, and the manual signing tool `custody:sign` with its deal-engine-host part `custody:sign:host` (§4.8).
- SettlX `contracts/vault-registry`, `contracts/reserve-vault`: the Soroban contracts.
- Private blockchain `contracts/origin/{VaultRegistry,VaultFactory,ReserveVault,RedemptionPayout,DepositEscrow}.sol`: the EVM contracts.
- Private blockchain `scripts/deploy-custody-v2.ts` and `scripts/lib/custody-v2.ts`.

Every SettlX command runs as `corepack pnpm ...`, because `pnpm` is not on the PATH. Every vault has the same owner order on both chains: `[owner 0 = server key, owner 1 = co-signer, owner 2 = cold key]`.

**What the design guarantees.** No single key, machine or guardian can take vault reserves, and no single guardian can freeze routine reserve movement; a stolen stamped key can cancel pending transfers until the admin declares it. While one honest guardian holds the role and watches, a compromised admin multisig cannot rescue a vault into a target of its choosing for at least the guardian-removal delay (14 days). The payout float (at most the hot ceiling) is not reserves: the host's payer key can spend it, and a compromised admin can take it after one registry delay unless two guardians declare the payout, or the address it would drain the float to (a payout address it announces, or a vault it lists), compromised in that window. Every step pages. Within that window the multisig is contained against rescues by the guardians' veto, and against ordinary transfers out of vaults stamped with keys it chose by the deal-engine, which puts money only into vaults stamped with SettlX's own pair (below). Past that window a compromised multisig is not contained.
- Every transfer out of a vault needs two of its three owners and waits the vault delay (24 h). Rescues wait it too.
- **Declaring** an address compromised takes **two guardians**, or the multisig alone. One guardian's call is only a vote (`CompromiseVoted` / `cmp_vote`); it takes effect when a second, different guardian votes within one registry delay of the first (§4.1).
- **Vetoing** a rescue target takes **one guardian** (or the multisig). A vetoed vault never receives a rescue, but stays listed and a destination for ordinary transfers, so a veto can stop a rescue and never routine movement.
- A rescue by the multisig needs the co-signature of a *senior* guardian: one who has held the role for a full vault delay (24 h).
- A guardian leaves only when its removal is final, the guardian-removal delay after the multisig schedules it. Until then it keeps the role, its veto and its vote, even if it is declared (that only strips its seniority).
- The multisig's fastest path to a rescue is to grant a guardian role to a key it controls (one delay until that key is senior) and propose (one delay until it runs). The guardian-removal delay is at least three vault delays, and 14 days by default, so every honest guardian still holds the role, and can veto the target, when that rescue could run.
- On Sepolia, once the payout's guard is set, every payout role grant, every revocation of a pauser or an admin, and every raise of `maxPayout` is scheduled first (paged `RoleChangeScheduled`, `MaxPayoutScheduled`) and applies only one registry delay later. That is the guardians' window to declare the payout (§4.2).
- On Sepolia, once the escrow's registry is set, every escrow role change is scheduled the same way, every grant and every revocation, the sweeper's included (paged `RoleChangeScheduled`). A compromised multisig can no longer take escrow deposits unseen: every escrow role change waits one registry delay and is paged. In that window one guardian pauses deposits, which bounds what it can reach to what arrived before the pause (the deal-engine meanwhile sweeps what it can into SettlX's own vaults, unless the multisig has delisted them), and two guardians declaring the address it listed stop it entirely. Past the delay, a pauser grant it scheduled alongside lets it unpause, so from then on only the declaration holds. (§4.2, §8)

What it does not guarantee:
- It is time, not a cryptographic guarantee. Once the honest guardians' removal is final, a guardian the multisig planted can co-sign its rescues into a target nobody vetoed. The defence is the pages: an unplanned `RoleGranted` / `grd_add` or `GuardianRemovalScheduled` / `grd_rm` is an incident (§8). Nothing on chain cancels a scheduled removal, not even the guardians. What the guardians can do in those 14 days is veto every vault the multisig could rescue into, at its announcement, and escalate off chain, to the other key holders and the SettlX team.
- A stolen stamped key (the co-signer or the cold key) can cancel every pending transfer on every vault until the multisig declares it (§4.4). Every vault cancel pages (§8).
- **The stamped pair is the multisig's to change, at once** (`setKeys` / `set_keys`, paged `KeysChanged` / `keys`). Every vault built after a change carries the new pair, and two keys the multisig holds are two of that vault's three owners: an ordinary 2-of-3 transfer empties it after the vault delay, and a veto, which only stops rescues, does not stop that. What keeps reserves out of such a vault is the deal-engine: it opens no vault while the factory or registry stamps a pair other than its own `RAILS_SEPOLIA_COSIGNER` / `RAILS_SEPOLIA_COLD` (`RAILS_STELLAR_…` on Stellar), and never sweeps, parks or drains into, nor refills out of, a vault whose owner 1 and owner 2 are not that pair (§8 `KeysChanged`). So a compromised multisig cannot get vault reserves into such a vault through the deal-engine: that takes **two parties**, the multisig and the deal-engine (its host or its configuration), compromised together. Deposits waiting in the Sepolia escrow are covered by the escrow's own delay (above): the multisig can list an address of its own through a `FACTORY_ROLE` it grants itself, but the `SWEEPER_ROLE` it would sweep into it with waits one registry delay, paged, and so does revoking the engine's sweeper. It can, however, delist the engine's vaults at once (`remove`, or `removeVault` through that `FACTORY_ROLE`): the engine's sweeps then fail and deposits pool in the escrow for its sweeper. So an unplanned `Removed` of a live engine vault is a cue for one guardian to pause the escrow at once (§8): the pause bounds the loss to what arrived before it, and only two guardians declaring the address it listed stop it. The answer to an unplanned key change is to stop the deal-engine and have two guardians declare every vault built since and every address announced since (§8); with the engine stopped nothing sweeps the escrow, so a guardian pauses it too, and what is already in it is defended by those declarations alone. The answer to an unplanned `FACTORY_ROLE` grant or escrow `RoleChangeScheduled` is different: a guardian pauses the escrow, the deal-engine keeps sweeping it (it never sweeps into a vault without SettlX's pair), and two guardians declare every address listed since (§4.2, §8). The new keys themselves are protected: only the multisig could declare them.
- **What one rogue guardian can still do:**
  - veto every vault as a rescue target, the existing ones and each new one at its announcement. Its vetoes outlive its removal. A real rescue (a vault left with fewer than two healthy owners) then waits until its removal is final: the guardian-removal delay (14 days) after the multisig schedules it, and anyone carries it out once due, within the 7-day window after which it would lapse (§4.5). Then it waits for a vault built after that (one delay to list it) and the rescue's own delay;
  - pause the Sepolia payout and escrow: it holds `PAUSER_ROLE` on both. Another guardian unpauses. The multisig holds no `PAUSER_ROLE` on either and cannot get one at once (a grant waits one delay), and revoking the rogue guardian's `PAUSER_ROLE` waits one delay too;
  - cast single votes, which do nothing alone. Never second a vote you cannot tie to a reason (§4.2).
- Two rogue guardians together can declare, and so freeze, as one could before this design.
- The multisig can grant a guardian role to a key it controls a full delay before it needs it. That shows up as a public `RoleGranted` / `grd_add` event, and that event is what to watch for (§8).
- Nothing helps if no honest guardian is left.

---

## 1. Who holds what

Fill in the names and addresses before the cut-over. Keep this table current. A change to it is a change to custody, and a second key holder reviews it.

| Key holder | Cold key: Sepolia address | Cold key: Stellar G key | Guardian Sepolia / Stellar (yes/no) | Safe owner (yes/no) | Stellar admin signer (yes/no) |
|---|---|---|---|---|---|
| _Name A_ | `0x…` (only if A holds the cold key) | `G…` | yes: `0x…` / `G…` | yes | yes |
| _Name B_ | — | — | yes: `0x…` / `G…` | yes | yes |
| _Name C_ | — | — | no | yes | yes |
| … | | | | | |

Machines:

| Holder | What it holds | Role on chain |
|---|---|---|
| Deal-engine host (`usecert-vps`) | **owner 0 of each vault.** One fresh key per vault, encrypted in `rail_vault_keys`, exactly one row per non-retired vault. | Can sign a vault transfer only together with the co-signer. |
| Deal-engine host | The Sepolia operator key `RAILS_SEPOLIA_KEY` | Holds `CREATOR_ROLE` on the factory, `SWEEPER_ROLE` on the escrow and `PAYER_ROLE` on the payout. Can open vaults, sweep deposits into vaults and park float in vaults, which reach only the registry's wallets. `PAYER_ROLE` also pays the payout's float to any address, at most `maxPayout` per transaction: the float is not reserves, and this key is what reaches it (§0). |
| Deal-engine host | The Stellar sponsor (`RAILS_STELLAR_SPONSOR_SECRET`), treasury (`RAILS_STELLAR_TREASURY_SECRET`) and fee account | The sponsor is the registry's creator and pays fees. The treasury is the hot wallet. |
| Co-signer host | **owner 1 of every vault** (one Sepolia key, one Stellar key) | Signs only what its policy allows (§3). Also runs the monitor. |
| The cold-key holder (one named person, hardware wallet) | **owner 2 of every vault** | Can cancel any pending transfer alone. Together with owner 0 or the co-signer, can move a vault. |

Nobody else holds a vault key. No host ever holds two owner keys of one vault.

Rules this table must respect. The contracts enforce some, the deploy scripts the rest, as each says:
- **At least two guardians per chain.** At least two must be *senior*, meaning they have held the role for a full delay. Declaring takes two guardians within one delay (§4.1), so with only two, one guardian out of reach leaves declaring to the multisig: three or more, reachable at any hour, is better.
- **A guardian is never** the co-signer, the cold key, the admin (the Safe or the Stellar admin account), the operator or the deployer.
  - The registries enforce the first three, on both chains: a protected (stamped) key can never become a guardian, and a guardian can never be protected; and the admin can never be a guardian. On Sepolia, granting `GUARDIAN_ROLE` to an account holding `DEFAULT_ADMIN_ROLE` reverts `IsAdmin`, and granting `DEFAULT_ADMIN_ROLE` to a guardian reverts `IsGuardian`; on Stellar `add_guardian` refuses the admin.
  - The deploy scripts enforce the operator and the deployer at deployment. After it, nothing on chain stops the multisig granting the guardian role to the operator: `custody:check` reports it (§6.3), and `RoleGranted` / `grd_add` pages.
- **One person, separate keys.** If the cold-key holder is also a guardian, their cold key and their guardian key are two different addresses on each chain, ideally on two different hardware wallets. The registries refuse to make the cold key a guardian.
- **The co-signer and the cold key are different keys.** Both are "stamped" into every vault and "protected" in the registry.
- **Admin:**
  - Sepolia: a Safe (app.safe.global, Sepolia, threshold 2, owners = the named key holders, **at least threshold + 1 of them** (three for threshold 2), so that one lost key does not lock it, and **no module enabled**). It is the only `DEFAULT_ADMIN_ROLE` holder on the registry, factory, escrow and payout.
  - Stellar: a classic multisig account (thresholds low/med/high = 2/2/2, master weight 0, one weight-1 signer per named key holder, **at least three**, so that one lost key does not lock it: 2-of-3, like the Safe's threshold + 1 owners). It is the registry's `admin`.
  - Neither may have a platform key as an owner or signer: the operator, the Stellar sponsor, hot wallet and fee account, the co-signer, the cold key, or any vault's server key (owner 0). `custody:check` checks all of this (§6.3).
- **Recommended:** at least one guardian who is not also a Safe owner or Stellar admin signer. The guardians' veto is what stops the multisig.

---

## 2. The co-signer host

A separate VPS, **not** `usecert-vps`. It holds owner 1 of every vault and runs the monitor that pages the guardians. It must keep running when the deal-engine host is the thing that was compromised.

The monitor pages **every** proposal, rescue, co-signature, cancellation, execution and receipt on a vault the factory or registry built, to the webhook, the routine ones too (at low priority). Nothing a vault does or receives is silent: the admin team sees it all, and the urgent ones are marked URGENT. So `ALERT_WEBHOOK_URL` on this host must point at the admin team's channel (§8).

### 2.1 Host

- Service user `cosigner`. It has no sudo, is not in the docker group and has no login shell:
  ```bash
  sudo useradd --system --create-home --home-dir /var/lib/settlx-cosigner --shell /usr/sbin/nologin cosigner
  sudo install -d -o cosigner -g cosigner -m 0700 /var/lib/settlx-cosigner
  sudo install -d -o cosigner -g cosigner -m 0700 /etc/settlx-cosigner /etc/settlx-cosigner/keys
  ```
- **Code.** A read-only checkout owned by root, for example `/opt/settlx` for SettlX at the reviewed commit. `@settlx/shared` links `@securex/core` from `../../../private blockchain/packages/core`, so the private blockchain repo must sit beside it, the same layout as on the deal-engine host. Then run `corepack pnpm install --frozen-lockfile` and `corepack pnpm --filter @settlx/shared build`.
- **Network.**
  - It listens only on the Tailscale interface: `COSIGNER_HOST` is the host's Tailscale IP, never `0.0.0.0`.
  - The firewall drops everything else:
    ```bash
    sudo ufw default deny incoming
    sudo ufw default allow outgoing
    sudo ufw allow in on tailscale0 from <deal-engine Tailscale IP> to any port <COSIGNER_PORT> proto tcp
    sudo ufw allow in on tailscale0 to any port 22 proto tcp
    sudo ufw enable
    ```
  - Restrict the port in the Tailscale ACL too, so only the deal-engine node can reach it.
  - The server speaks plain HTTP. Tailscale encrypts the traffic, and the HMAC authenticates every request.
  - Check from outside the tailnet: `curl --max-time 5 http://<public IP>:<COSIGNER_PORT>/v1/keys` must fail.
- **Its RPC endpoints are its own.** `SEPOLIA_RPC` and `STELLAR_RPC` must be independent of the deal-engine's `RAILS_SEPOLIA_RPC` and `RAILS_STELLAR_SOROBAN_RPC`: a different provider or at least a different account, with API keys that exist only on this host. The co-signer trusts its RPC for every fact it checks, so an RPC the attacker controls would let it be lied to. The Stellar RPC must answer `getHealth` with `oldestLedger`, and `getLatestLedger` with the ledger's `closeTime` (stellar-rpc does both): without a close time the watch pages a stall (§8).
- **Each endpoint is a single node, not a load-balanced one.** Behind a balancer, two reads of one request can come from backends at different heights. The co-signer reads the settlement state of pending refills before the hot balance, so that a refill executing in between is counted twice, never zero times; a balancer answering the two reads from different heights can still count it zero times and let the hot wallet pass its ceiling. On Sepolia a lagging `getLogs` backend can also let the watch skip blocks: `getLogs` does not say how far its node has got. (On Stellar the watch never moves its cursor past the `latestLedger` its `getEvents` answer reports, so a lagging backend reads as "behind the head" and pages after `MONITOR_STALL_MINUTES`.) The same holds for every guardian's watcher (§4.7).

### 2.2 Keys

Generate the keys on this host, as `cosigner`, from the cosigner package so that `ethers` and the Stellar SDK resolve:

```bash
sudo -u cosigner bash      # the account's own shell is nologin
umask 077
cd /opt/settlx/services/cosigner
node -e "console.log(require('ethers').Wallet.createRandom().privateKey)" > /etc/settlx-cosigner/keys/sepolia
node -e "console.log(require('@stellar/stellar-sdk').Keypair.random().secret())" > /etc/settlx-cosigner/keys/stellar
openssl rand -hex 32 > /etc/settlx-cosigner/keys/hmac
chmod 0400 /etc/settlx-cosigner/keys/*
# The public addresses, for the deploys (§5.3, §5.4); the service is not running yet:
node -e "const f=require('fs');console.log(new (require('ethers').Wallet)(f.readFileSync('/etc/settlx-cosigner/keys/sepolia','utf8').trim()).address)"
node -e "const f=require('fs');console.log(require('@stellar/stellar-sdk').Keypair.fromSecret(f.readFileSync('/etc/settlx-cosigner/keys/stellar','utf8').trim()).publicKey())"
```

- The HMAC key (hex, at least 32 bytes) is shared with the deal-engine as `RAILS_COSIGNER_HMAC_KEY` (§5.6). Move it over a secure channel, never in chat or email.
- The service refuses to start if `COSIGNER_HMAC_KEY`, `SEPOLIA_COSIGNER_KEY` or `STELLAR_COSIGNER_SECRET` is set in its environment. Keys are read only from the files named by the `*_FILE` variables.
- Back up the two signing keys offline (sealed, two holders). If they are lost, every vault is left with owner 0 and the cold key only, so no rescue is needed. The run-time recovery is under "stamped key incident" in §4.4.

### 2.3 Environment file

`/etc/settlx-cosigner/env`: owner `cosigner`, mode `0600`. The template, with every variable explained, is `services/cosigner/.env.example`. The service reads only its own environment. It never reads the deal-engine's `.env` and never talks to its database.

```bash
sudo install -o cosigner -g cosigner -m 0600 /dev/null /etc/settlx-cosigner/env
sudoedit /etc/settlx-cosigner/env
```

### 2.4 systemd unit

`/etc/systemd/system/settlx-cosigner.service`:

```ini
[Unit]
Description=SettlX reserve co-signer and monitor
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
User=cosigner
Group=cosigner
WorkingDirectory=/opt/settlx/services/cosigner
EnvironmentFile=/etc/settlx-cosigner/env
ExecStart=/opt/settlx/services/cosigner/node_modules/.bin/tsx src/main.ts
Restart=on-failure
RestartSec=10
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/settlx-cosigner

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now settlx-cosigner
journalctl -u settlx-cosigner -f      # expect: cosigner listening on <ip>:<port>
```

- `COSIGNER_AUDIT_PATH=/var/lib/settlx-cosigner/audit.log`.
- The monitor keeps its cursors next to the audit log, in `audit.log.sepolia-cursor` and `audit.log.stellar-cursor`, and the Sepolia vaults whose logs it reads in `audit.log.sepolia-vaults`.
  - The vault list is learnt from the factory's `VaultCreated` and the registry's `Announced` with kind 1 (only the factory's `announceVault` emits those). Vault logs are queried by address, in batches of 100, so a contract that only mimics a vault's events is never read.
  - The file is rebuilt from `SEPOLIA_START_BLOCK`, without paging, when it is missing, unreadable, holds no valid vault list, or was written for another registry or factory. Each case but a missing file logs `<path>: <why>; the Sepolia vault list is read again from block <N>`. Proposals are paged only once the list has caught up with the cursor.
  - **One-time rebuild on upgrade.** A co-signer upgraded from a version without this file has a cursor but no list. It first reads the list from `SEPOLIA_START_BLOCK` up to its cursor at up to 40,000 blocks per pass: about 11 passes (about 5 minutes) for two months of Sepolia. New events wait until it is done; a rebuild longer than `MONITOR_STALL_MINUTES` pages "behind the head".
  - **`SEPOLIA_START_BLOCK` must be at or before the registry's deploy block.** A vault created before the start block is never in the list, so its proposals and rescues are never read, and nothing warns about it.
- `PrivateTmp` gives `tsx` a writable `/tmp` under `ProtectSystem=strict`.

### 2.5 Audit log copied off-host, hourly

The audit log is hash-chained. Editing, inserting or reordering lines is detected on start. Cutting lines off the end is not, so the off-host copy is the reference.

Copy it hourly, together with its last hash, to a bucket that **the deal-engine host cannot write**. Use credentials that exist only on this host, ideally write-only, on a bucket with versioning or object lock.

Any copy tool works (rsync to a backup host, rclone or the provider's CLI to a bucket). With `rclone` and a remote named `audit`, as a systemd timer running as root:

```bash
# /usr/local/sbin/settlx-cosigner-backup
set -eu
ts=$(date -u +%Y%m%dT%H%M)
rclone copyto /var/lib/settlx-cosigner/audit.log "audit:settlx-cosigner-audit/audit-$ts.log"
tail -n 1 /var/lib/settlx-cosigner/audit.log | jq -r .hash > /run/settlx-cosigner-lasthash
rclone copyto /run/settlx-cosigner-lasthash "audit:settlx-cosigner-audit/lasthash-$ts"
```

`settlx-cosigner-backup.timer` uses `OnCalendar=hourly`. Check during the drill (§7) that the latest off-host copy is a prefix of the live file.

### 2.6 Checks after start

From the deal-engine host, over Tailscale:

```bash
curl -s http://<cosigner tailscale name>:<COSIGNER_PORT>/v1/keys
# {"evm":"0x…","stellar":"G…"}: must equal the addresses printed in §2.2
```

- At start, the service checks that `SEPOLIA_RPC` is chain 11155111 and that `STELLAR_RPC` serves `STELLAR_PASSPHRASE`. If either is wrong, it exits.
- It reads the payout's `token()`, `maxPayout()` and `feeBps()`.
  - `token()` must be `SEPOLIA_TOKEN`, so the float watch (§8) reads the right token. If not, it exits.
  - `PAYOUT_ALERT_ABOVE` must be below the **net** leg of a max payout, `maxPayout - floor(maxPayout × feeBps / 10000)`. The contract caps the gross, and the watch sees the net transfer to the customer. Only then does a stolen payer key paying `maxPayout` at a time still page. If not, the service keeps running and signing, and its first Sepolia pass pages URGENT `Sepolia payout: PAYOUT_ALERT_ABOVE does not catch a max payout: lower it.` (§9.13).
  - It reads the token's `decimals()` (`SEPOLIA_TOKEN`) and the SAC's `decimals` (`STELLAR_ASSET_CONTRACT`). Either one differing from `SEPOLIA_DECIMALS` / `STELLAR_DECIMALS` stops the start, for example `SEPOLIA_TOKEN has 6 decimals on chain, but SEPOLIA_DECIMALS is 18: fix SEPOLIA_DECIMALS`: a wrong value would scale every limit (§9.1).
  - If any of these reads fails or times out, it exits, and systemd restarts it (§9.12).
- It logs which networks it watches and from which block and ledger: `monitor watching Sepolia from block …, Stellar from ledger …` (`monitor (watch-only) watching …` on a guardian's watcher, §4.7). It refuses to start with neither `SEPOLIA_RPC` nor `STELLAR_RPC` set.
- It then reads the factory's `cosigner()`/`cold()` and the Stellar registry's `keys()`. Any difference from its own key or from `SEPOLIA_COLD`/`STELLAR_COLD` is paged as URGENT. See §8 and §9.6.
- Within a minute the heartbeat check (§2.7) shows a first ping, and `journalctl -u settlx-cosigner` has no `heartbeat not delivered`.

### 2.7 Heartbeat: a dead-man check

The monitor runs inside the co-signer process, so it cannot page its own death. A dead-man check pages instead, when the pings stop.

**What pings and when.** After every monitor pass (every 30 s) in which every watch was healthy, the service sends `GET` to `HEARTBEAT_URL`. No ping goes out when:
- the process is down, crash-looping (§9.6) or hung;
- a watch's poll failed in that pass (RPC down, a page that could not be delivered), even while the failure is too recent to page (`MONITOR_POLL_FAIL_MINUTES`, default 5);
- a watch has been behind the chain head for longer than `MONITOR_STALL_MINUTES`;
- a chain head is stale: older than `MONITOR_MAX_HEAD_AGE_SECS` (default 600) by its own block or ledger time, or not advanced for that long. An RPC whose head stops moving would otherwise look exactly like "caught up" while nothing is read.

A failed ping is logged (`heartbeat not delivered: …`) and sent again after the next pass. It never stops the service. Nothing is pinged before the first pass completes, and never by a monitor with no network to watch (the service refuses to start without one).

**One loop for both chains.** Each pass runs the Sepolia and the Stellar watch side by side and waits for both, so that one ping means both chains are healthy. The cost: a long pass on one chain delays the other chain's next pass. A routine pass takes seconds. A catch-up pass can take minutes, for example a new watcher started from the deploy block, which reads up to 40,000 Sepolia blocks per pass, or an RPC answering every call at the 15-second timeout. The other chain's pages then arrive minutes late, but none is lost: its cursor has not moved, and the next pass reads from it.

**Set it up once:**
1. Create a check on a dead-man service, for example healthchecks.io (hosted or self-hosted). Use an account the deal-engine host has no credentials for, and add every guardian to the project.
2. Schedule: **period 5 minutes, grace 10 minutes.** A healthy service pings about ten times in a period, so one failed pass does not alert; a dead one alerts within 15 minutes.
3. Notifications: send the "down" alert **to every guardian directly** (email plus SMS, phone or a chat app), not only to the channel behind `ALERT_WEBHOOK_URL`. The alert must arrive when the co-signer host and its webhook are both gone.
4. Put the check's ping URL in `/etc/settlx-cosigner/env` as `HEARTBEAT_URL`. Anyone holding it can keep the check green, so treat it as a secret: in the env file only.
5. Restart the service and confirm the first ping (§2.6).

The service refuses to start without `HEARTBEAT_URL`. Only `COSIGNER_DEV_NO_HEARTBEAT=1` (exactly `1`) lets it start without one, for development. Never set it on the real host.

**When the check alerts:** until it is green again, nobody is watching through this host. Look for the `monitor stalled` page that names the cause (§8). If none arrived, the process or the host is down: check `systemctl status settlx-cosigner` and the host. Meanwhile the guardians' own watchers (§4.7) keep paging. Without one, a guardian watches the contracts by hand on Etherscan and Stellar Expert.

### 2.8 Alert emails

Every page also goes by email to SettlX, one email per page, so every vault proposal, cancel, rescue and execution reaches a mailbox during its delay, and not only the webhook channel. The subject is `[SettlX custody] …`, with `URGENT` and high priority on urgent pages.

**How it is delivered.** Each page is written to a spool on this host's disk (`<COSIGNER_AUDIT_PATH>.mail-spool`, mode `0600`) before the webhook is posted. At the end of every monitor pass the spool is sent, oldest first, and a sent page leaves the spool. So:
- an SMTP outage delays the emails but never the webhook pages or the watch: the spool waits and is sent when the provider answers again, in order, even after a restart;
- a webhook outage does not stop the emails: the page was spooled before the post failed;
- a page the watch repeats because its webhook post failed is emailed once (a page already waiting, or sent within the last hour, is not spooled again). After a restart one duplicate email is possible; a lost one is not.

When emails keep failing for longer than `MAIL_FAIL_MINUTES` (default 15), that is paged once to the webhook (`Co-signer alert emails are failing …`), and once more when they flow again. It does not stop the heartbeat: the watch itself is fine.

**Set it up once:**
1. An SMTP account that only this host uses, at a provider the deal-engine host has no credentials for (a transactional mail service, or the company's mail server). Port 465 (`smtps://`) or 587 (`smtp://`, upgraded with STARTTLS).
2. Write its URL with the credentials to a file the service reads, mode `0400`, never into the environment (the service refuses `ALERT_SMTP_URL`):
   ```bash
   sudo install -o cosigner -g cosigner -m 0400 /dev/null /etc/settlx-cosigner/keys/smtp
   sudoedit /etc/settlx-cosigner/keys/smtp     # smtps://<user>:<password>@<host>:465
   ```
   Percent-encode any `@`, `:` or `/` in the user or password.
3. In `/etc/settlx-cosigner/env`: `ALERT_SMTP_URL_FILE=/etc/settlx-cosigner/keys/smtp`, `ALERT_EMAIL_FROM` (an address the provider may send from; SPF and DKIM set for it) and `ALERT_EMAIL_TO`: the SettlX custody mailbox, comma-separated if more than one. Use a mailbox that is read, ideally a group address that reaches the admin team and every guardian.
4. Restart and confirm the start line says `emailing every page to …`. Every start pages `Co-signer started on <host>: watching …` at low priority: it must arrive on the webhook at once and by email within one pass (30 s). A start nobody planned is worth asking about.

The service refuses to start without these three. Only `COSIGNER_DEV_NO_EMAIL=1` (exactly `1`) lets it start without them, for development. Never set it on the real host.

---

## 3. Limits

The co-signer's policy, per network, is set in `/etc/settlx-cosigner/env`. Values are **whole tokens**: the service converts them itself (§9.1).

| Variable | Value | Meaning |
|---|---|---|
| `SEPOLIA_PER_MOVE` | `500000` (= the vault cap) | Largest single transfer it co-signs, for any reason. |
| `SEPOLIA_HOT_CEILING` | `500000` (= the hot max) | A refill is refused if the hot balance, plus refills it signed that have not yet executed, plus this one, exceeds this. |
| `SEPOLIA_PER_24H` | `500000` (= the hot max) | Refills it signs in any rolling 24 h. Rotations and spreads are exempt: they stay inside the vault set. |
| `STELLAR_PER_MOVE` / `STELLAR_HOT_CEILING` / `STELLAR_PER_24H` | same figures | Same rules on Stellar. |

The figures match the deal-engine's `DEFAULT_POLICY` (`plan.ts`): vault cap 500,000 and hot max 500,000.

Related settings that must agree:
- **Deal-engine `RAILS_SEPOLIA_HOT_CEILING`** (whole tokens) must equal the co-signer's `SEPOLIA_HOT_CEILING`. `custody:check` compares the payout's `maxPayout` with it. Nothing compares the two copies, so drift goes unnoticed (§9.2).
- **The payout's `maxPayout`** is set at deployment (`MAX_PAYOUT`, 25,000 or the agreed figure). Only the admin (the Safe) can change it. It must stay at or below the hot ceiling.
  - A cut applies at once: `setMaxPayout(value)` with a value at or below the cap.
  - A raise waits one registry delay: the Safe calls `scheduleMaxPayout(value)` (paged `MaxPayoutScheduled`), then, once due, `setMaxPayout(value)` with that same value (paged `MaxPayoutSet`). It must be applied within 7 days of falling due (`SCHEDULE_WINDOW`), or it lapses (`MaxPayoutRaiseHasLapsed`) and must be scheduled again. One raise is pending at a time; `cancelMaxPayout()` withdraws it.
  - Announce every raise to the guardians before scheduling it: an unannounced `MaxPayoutScheduled` is their cue to declare the payout (§4.2).

**Changing a limit** is a co-signer host change:
1. Write it up: old value, new value, reason.
2. A second key holder reviews it.
3. Edit `/etc/settlx-cosigner/env`, then `sudo systemctl restart settlx-cosigner`.
4. For the hot ceiling, update `RAILS_SEPOLIA_HOT_CEILING` on the deal-engine host in the same change.
5. Run `custody:check`.

Restarting does not reset any counter. Counters come from the audit log.

---

## 4. Guardian actions

None of these go through SettlX. Guardians act from their own hardware wallets, directly against the contracts:
- **Sepolia:** Etherscan Write tab, or the Safe for multisig actions.
- **Stellar:** Stellar Lab (lab.stellar.org, Testnet), with Freighter backed by a Ledger.

Where a move needs signatures by hand (an owner-key incident, a rescue, a cancel), `custody:sign` (§4.8) builds and checks them. It is a local command, run from a reviewed checkout on the key holder's own machine. It reads nothing from the deal-engine host and never sends anything: the submission still goes through Etherscan, the Safe or Stellar Lab.

Each guardian account must hold a little Sepolia ETH and a little XLM for fees. Keep both topped up.

Contract addresses:
- **Sepolia:** registry, factory, escrow, payout. They are in `custody-11155111.json` and in the deal-engine `.env` as `RAILS_SEPOLIA_REGISTRY`, `RAILS_SEPOLIA_FACTORY`, `RAILS_SEPOLIA_ESCROW` and `RAILS_SEPOLIA_PAYOUT`.
- **Stellar:** the registry (`custody-stellar.json`, `RAILS_STELLAR_REGISTRY`).

Write them here at the cut-over:

| | Sepolia | Stellar |
|---|---|---|
| Registry | `0x…` | `C…` |
| Factory | `0x…` | (the registry builds vaults) |
| Escrow / payout | `0x…` / `0x…` | — |
| Hot wallet | the payout `0x…` | treasury `G…` |

Amounts in manual calls:
- Sepolia: token base units (USDC, 6 decimals).
- Stellar: stroops (7 decimals, `i128`).

A transfer is identified by **vault and id** together. Ids are not unique across vaults.

### 4.1 Who declares and who vetoes what

Guardians have two powers, and they differ.

**Declaring** an address compromised is **permanent**. The address is blocked for good:
- no vault can send to it, including a transfer already waiting;
- it is delisted at once;
- it can never be listed again;
- a declared owner key can no longer sign or cancel;
- a declared payout contract never pays again.

Declaring takes **two guardians**, or the multisig alone. A guardian's call is a vote:
- The first vote is recorded and changes nothing (`CompromiseVoted` / `cmp_vote`).
- The declaration takes effect (`Compromised` / `compromis`, naming the guardian whose vote completed it) when a second, different guardian votes **within one registry delay (24 h) of the first**, while the first still holds the role.
- A vote older than one delay, or whose guardian has left the role, no longer counts: the next vote starts afresh, as a new first vote. Its own guardian may also cast it again once it has expired.
- The same guardian voting twice on a live vote is refused (`AlreadyVoted` / "already voted"). An address already declared is refused, for the multisig too (`IsCompromised` / "already compromised").
- The multisig declares alone, at once, and clears any pending vote.

**Vetoing** a rescue target is what **one guardian** (or the multisig) does alone:
- From then on, for good, no rescue (an owner's or the multisig's) can be proposed into that vault, or run into it if it was proposed before (`RescueTargetVetoed` / "rescue target vetoed").
- Nothing else changes: the vault stays listed, a destination for ordinary 2-of-3 transfers, and a source.
- Only a vault the factory (Sepolia) or the registry (Stellar) built can be vetoed, the only kind a rescue can go to (`NotAVault` / "not a vault" otherwise). A vault counts as built from its announcement, a full delay before it can receive a rescue, so a veto at the announcement is always in time. A second veto is refused (`AlreadyVetoed` / "already vetoed").

| What | Who | Effect |
|---|---|---|
| A destination: the hot wallet/payout, any listed address, or one announced and not yet live | **Two guardians**, or the multisig | Nothing can be sent to it again. A replacement must be announced by the multisig and waits 24 h. |
| A vault's server key (owner 0) | **Two guardians**, or the multisig | That vault keeps two healthy owners (co-signer and cold key). |
| A vault itself | **Two guardians**, or the multisig | Delisted. Its honest owners can still move its funds out, and the co-signer still signs a ROTATION out of it, and only that ("A delisted vault with money in it", §4.2). |
| A rescue target (the veto) | **Any one guardian**, or the multisig | No rescue can ever go into it. It stays listed and keeps taking ordinary transfers. |
| Another guardian | Two guardians, or the multisig | It loses seniority, and keeps its role, its veto and its vote. This is an abuse path; investigate at once. |
| **A stamped key** (the co-signer or the cold key) | **The multisig only**; guardians cannot, not even two | Every vault loses that owner at once. Use only for a stamped key leak (§4.4). |

Calls:
- **Sepolia:** `VaultRegistry.declareCompromised(who)`: each guardian sends its own, or the Safe for a stamped key. `VaultRegistry.vetoRescueTarget(who)`.
- **Stellar:** `declare_compromised(by, who)` and `veto_rescue_target(by, who)`. `by` is your guardian G, or the admin account, and it must authorise.
- **Reading the state:** Sepolia `isCompromised(who)`, `compromiseVoter(who)` and `compromiseVotedAt(who)` (the pending vote: first voter and time; zero when none), `rescueVetoed(who)`. Stellar `is_compromised(who)`, `compromise_vote(who)` (the first voter and its time, or none; it returns an expired vote too), `is_rescue_vetoed(who)`.

### 4.2 Routine guardian actions

**Declaring an address: your vote, then the second guardian.** One guardian's call is only a vote (§4.1). It takes two:
1. Cast your vote.
   - **Sepolia:** Etherscan → VaultRegistry `0x…` → Contract → Write Contract. Connect the hardware wallet. `declareCompromised(who = <the address>)` → confirm on the device. The page `Sepolia registry CompromiseVoted(who=…, by=<you>)` follows.
   - **Stellar:** Stellar Lab → Build transaction, source account your guardian G. Operation: Invoke Contract Function on the registry `C…`, function `declare_compromised`, with `by` = your G and `who` = the address. Simulate → sign with Freighter + Ledger → Submit. The page `Stellar registry cmp_vote: <who> <you>` follows.
2. Reach a second guardian at once, by phone or the agreed channel: the address, the reason and your transaction. They check the page and the reason themselves, then cast their vote the same way. Their vote must land **within one registry delay (24 h) of yours**, and before the moment it matters: a pending move's run time, or an announcement's `activeAt`. Their vote completes it: the page is `Compromised(who=…, by=<them>)` / `compromis`.
3. If no second guardian can act in time, ask the multisig: it declares alone. To stop one pending move meanwhile, the cold-key holder can cancel it alone (below).
4. Read `isCompromised(who)` / `is_compromised(who)`: it must be `true`. Tell the other key holders.
5. If the address was the live hot wallet, the multisig announces a fresh one (it waits 24 h). On Sepolia that is a fresh payout contract, so also set the new address as `SEPOLIA_PAYOUT` in `/etc/settlx-cosigner/env` on the co-signer **and on every guardian's watcher** (§4.7), and restart each: until then the co-signer refuses every refill to it (only `SEPOLIA_PAYOUT` is a hot wallet to it) and the payout watch (§8) still reads the old contract. The deal-engine's `RAILS_SEPOLIA_PAYOUT` changes with it. The engine cancels its refills still pending to the old payout by itself, once their delay has passed (§9.14).

A vote you did not cast, from another guardian, pages `CompromiseVoted` / `cmp_vote`. Never second a vote you cannot tie to a reason: ask its guardian first. A vote nobody seconds expires after one delay and changes nothing.

**A pending move you do not recognise.** This is the alert "Co-signed by us: NO", or any refill you did not expect. Two owners other than the co-signer signed it, so treat owner 0 or the cold key as leaked.
- The cold-key holder cancels it (below). One healthy owner is enough, and it stops that move at once.
- Two guardians, or the multisig, declare its **destination** compromised before its run time, as above, if it is not one of the platform's own wallets you know: the move can then never execute, nor any other move to it.
- Then find the leaked key: a move signed by owner 0 and the cold key means one of them leaked (§4.2 "A vault owner key may have leaked", §4.4).

**A rescue nobody announced** (`RescueProposed`, `AdminRescueCosigned`, Stellar `rescue` / `cosigned`). Any one guardian vetoes its target (next paragraph): the rescue can then never run.

**Vetoing a rescue target.** Do it **when an unplanned vault is announced**, not only when a rescue appears. The multisig can propose a rescue minutes before your removal is final, and you might be gone when it runs; a veto made at the announcement outlives you.
- **When:** any vault nobody planned, as soon as it pages: an `Announced(kind=1)` with no matching `VaultCreated` from the deal-engine's factory; a `VaultCreated` the deal-engine did not make; a vault built after an unplanned `KeysChanged` / `keys`; anything listed after an unplanned `FACTORY_ROLE` grant; and, at the latest, the target of any unannounced rescue.
- A veto only stops rescues. A vault built after an unplanned `KeysChanged` / `keys` needs more: the deal-engine stopped, and two guardians declaring it (§8, `KeysChanged`).
- **Sepolia:** VaultRegistry → Write Contract → `vetoRescueTarget(who = <vault>)`. The page `RescueTargetVetoed(who=…, by=<you>)` follows.
- **Stellar:** Stellar Lab, the registry, `veto_rescue_target` with `by` = your G and `who` = the vault. The page is `veto`.
- Read `rescueVetoed(who)` / `is_rescue_vetoed(who)`: it must be `true`.
- A veto is permanent. A vault vetoed by mistake can never be a rescue target again, so a rescue goes elsewhere. That is why every rescue is announced first (§4.3).

**The multisig moves on the payout float (Sepolia).** On a `RoleChangeScheduled` or a `MaxPayoutScheduled` nobody announced, two guardians declare **the payout** (`declareCompromised(<payout>)`), as above, before the change's `at`. A declared payout never pays again, whoever holds the payer key and whatever the cap. On an `Announced(kind=2)` nobody announced, two guardians declare **the announced address** before its `activeAt`: the multisig's other way to the float is `drain`, which reaches any listed wallet, and declaring the payout does not stop a drain. A declared payout needs replacing, as for the hot wallet above; the Safe can still `drain` its float into the platform's vaults, which is how that float is rescued.

**The multisig moves on the escrow (Sepolia).** On an escrow `RoleChangeScheduled` nobody announced (above all `SWEEPER_ROLE` or `DEFAULT_ADMIN_ROLE` to an address you do not know, `PAUSER_ROLE` to an address you do not know (it lets the multisig unpause), or a revocation of the operator's `SWEEPER_ROLE` or a guardian's `PAUSER_ROLE`), and on an unplanned `Removed` of a live engine vault: one guardian **pauses the escrow** at once (`pause()`). A compromised multisig can no longer take escrow deposits unseen: every escrow role change waits one registry delay and is paged. In that window one guardian pauses deposits, which bounds what it can reach to what arrived before the pause (the deal-engine meanwhile sweeps what it can into SettlX's own vaults, unless the multisig has delisted them), and two guardians declaring the address it listed stop it entirely. Past the delay, a pauser grant it scheduled alongside lets it unpause, so from then on only the declaration holds. The deal-engine's sweeps are not pausable, but a delisted vault takes nothing, so do not count on them. Two guardians declare every vault the multisig listed meanwhile (an `Announced(kind=1)` with no `VaultCreated` from the deal-engine's factory, after a `FACTORY_ROLE` grant) before its `activeAt`: a declared address is delisted, and `sweepTo` refuses it. Do not stop the deal-engine for this page alone: while its vaults stay listed, its sweeps are what drain the escrow. Unpause only once the key holders agree and the schedule is cancelled (`RoleChangeCancelled`) or understood.

**A vault owner key may have leaked** (owner 0, the deal-engine's per-vault key).
1. Two guardians, or the multisig, declare it, as above: `declareCompromised(<that owner address>)` / `declare_compromised(by=<you>, who=<owner G>)`. Once declared, that key can no longer sign or cancel.
   - From its next reserve pass, the deal-engine plans nothing out of or into that vault and never asks the co-signer about it. It logs the vault once per process ("has its owner 0 (the server key) declared compromised").
   - The co-signer refuses any REFILL or SPREAD out of that vault with `source server key declared`. It still signs a ROTATION out of it, but only into a listed, undeclared vault that the registry built and that the co-signer and the cold key co-own, and only up to the per-move limit. That is step 2.
2. The other two owners, the co-signer and the cold key, move the vault's money to a fresh vault with `custody:sign` (§4.8). A ROTATION counts toward no refill limit (neither the 24 h total nor the hot ceiling), so this does not eat refill headroom. The deal-engine cannot do this on its own: it always signs as owner 0.
   - **The destination:** a listed, active, undeclared vault that the registry built and that the co-signer and the cold key co-own. Use the rail's newest ACTIVE vault in the reserves panel, or a fresh one. Each move is at most the per-move limit (500,000) and the destination's room under the vault cap: split a larger balance into several moves, each with its own salt.
   - **Sepolia:**
     1. Anyone builds the payload, with the owners read from the vault on Etherscan (`owner0()`, `owner1()`, `owner2()`):
        ```bash
        corepack pnpm -s custody:sign build --chain evm --chain-id 11155111 --vault <vault> --kind transfer \
          --to <destination vault> --amount <base units> --decimals 6 --salt new --owners <owner0>,<owner1>,<owner2> --out move.json
        ```
        Check the printed digest against the vault's `transferDigest(to, amount, salt)` on Etherscan's Read tab.
     2. The cold key signs `move.eip712.json` on its hardware wallet (`cast wallet sign --ledger --data --from-file move.eip712.json`) and keeps the `0x…` signature.
     3. On the deal-engine host, ask the co-signer: `corepack pnpm -s custody:sign:host cosigner --payload move.json --reason ROTATION --out cosigner.sig.json`. Its answer is checked to be owner 1's signature over the same digest. A refusal names the policy rule (§3).
     4. `corepack pnpm -s custody:sign combine --payload move.json --sig 0x<cold signature> --cosigner-sig cosigner.sig.json` checks that the co-signature is owner 1's, then prints `propose(to, amount, salt, sigA, sigB)` with its arguments and calldata. Anyone submits it on the vault's Etherscan Write tab.
     5. After the delay, anyone submits `execute(id)` with the printed id.
   - **Stellar:** the same, with the co-signer as `b`: it signs only as the second signer of `propose`.
     1. Read the latest ledger on Stellar Expert. The co-signer refuses an authorisation valid for more than 120 ledgers (~10 minutes), and every authorisation in the payload expires at the same ledger. So steps 2 to 5 must be done within those 10 minutes. Rehearse it (§7).
     2. `custody:sign build --chain stellar --network testnet --vault <C…> --kind transfer --a <cold G…> --b <co-signer G…> --to <destination C…> --amount <stroops> --salt new --valid-until-ledger <latest + 100> --out move.json`
     3. The cold key signs its entry: in Stellar Lab or Freighter (pass the signed entry XDR), or the printed hash on a Ledger (pass `G…:<signature hex>`).
     4. On the deal-engine host: `custody:sign:host cosigner --payload move.json --reason ROTATION --out cosigner.sig.json`.
     5. `custody:sign combine --payload move.json --sig <cold> --cosigner-sig cosigner.sig.json --source <your G…> --rpc <Soroban RPC URL>` checks that the co-signature is `b`'s, simulates the call and prints the assembled envelope. Nothing is sent, and a bad signature fails here. Then Stellar Lab → Sign transaction with the source account → Submit.
     6. After the delay, `execute(id)` with the printed id.
   - Announce the move to every key holder before it is proposed. The co-signer's monitor pages it at low priority, because it co-signed it; a guardian's own watcher pages it as unverified.
3. Retire the emptied vault by hand. The deal-engine never rotates a vault whose owner 0 is declared, so it never retires an ACTIVE one by itself. Once the rescue has executed, the vault holds nothing, and no move out of it is pending in `rail_vault_moves`:
   1. On the deal-engine host, set its row to ROTATING:
      ```sql
      UPDATE rail_vaults SET status = 'ROTATING' WHERE address = '<vault>' AND status = 'ACTIVE';
      ```
   2. The next reserve pass retires it on the chain (`factory.retire` on Sepolia, `retire_vault` on Stellar) and marks it RETIRED. It then deletes the vault's owner-0 key row from `rail_vault_keys`, as it does for every vault it retires.
   3. Check that `custody:check` reports no key row and no balance for it.

**A delisted vault with money in it.** Two guardians or the multisig declared the vault itself, or it was removed from the registry before it was empty.
- Nothing on chain stops a delisted vault from proposing: only the destination is checked. The co-signer signs a **ROTATION** out of a vault the registry built and no longer lists, and nothing else: a REFILL or SPREAD out of it is refused with `vault not listed`. The destination rules are unchanged: a listed, active, undeclared vault the registry built, co-owned by the co-signer and the cold key.
- **While its owner 0 is healthy, the deal-engine empties it by itself. Do not also move it by hand.** From its next reserve pass the deal-engine reads the listing (`entries(vault).kind` on Sepolia, `kind_of(vault)` on Stellar: 1 while listed, 0 once declared or removed) and logs the vault once per process ("is no longer listed in the registry").
  - A delisted vault is never a refill source and takes no deposit or parked float.
  - An ACTIVE one gets a replacement at once, however young, and is set to ROTATING in the same database transaction that records the replacement. Once the replacement is active (the registry delay), the engine drains the vault into it by ROTATION (the vault delay), then retires it once it is empty and nothing is pending out of it or on its way into it, as for a monthly rotation. A ROTATING one simply keeps draining.
  - A listing that cannot be read is treated like an unknown owner 0 for that pass: no refill out, nothing in, no replacement.
  - A manual move and the engine's drain out of the same vault race: the second `execute` reverts on the balance. If the engine's move lost, and nothing is on its way into the vault, the engine cancels it on the chain with owner 0 (§9.14). If the manual one lost, the cold key cancels it (below).
- **Move it by hand only** when its owner 0 is declared too (the engine plans nothing for such a vault), or when the deal-engine is down. First check that no engine drain is pending out of it:
  ```sql
  SELECT id, reason, amount, to_address, ref, ready_at, propose_tx, signed, error FROM rail_vault_moves
   WHERE from_vault = (SELECT id FROM rail_vaults WHERE address = '<vault>') AND status = 'PROPOSED';
  ```
  The move's id on the chain is the vault's `transferId(to_address, amount, ref)` on Sepolia (Etherscan, Read tab), and on Stellar the row's `signed` (the vault's `transfer_id`). The vault's `pending(id)` shows whether it is on the chain.
  - A row whose `error` starts with `[unconfirmed]`, whose `ready_at` (for such a row, its broadcast deadline) has passed, and whose id the vault does not hold as pending (nor as `spent`) is not on the chain. Set it FAILED by hand before the manual move, or the deal-engine may still broadcast it when it runs again: `UPDATE rail_vault_moves SET status = 'FAILED' WHERE id = '<id>' AND status = 'PROPOSED';`. On Sepolia, if `signed` holds a co-signature, a refill's amount stays counted by the co-signer until its id is spent (§9.3, §9.4).
  - If any other row comes back, do not build a manual move: let that one run (anyone may submit `execute(id)` once its delay is over; the deal-engine records it on its next pass), and move by hand only what it leaves, after it executed. Otherwise, with `custody:sign` (§4.8):
  - Owner 0 healthy (the deal-engine is down), as owner 0 and the co-signer:
    1. Build a `transfer` payload as in step 2 above. On Stellar: `--a <owner 0 G…> --b <co-signer G…>`.
    2. On the deal-engine host: `custody:sign:host owner0 --payload move.json --out owner0.sig.json`, then `custody:sign:host cosigner --payload move.json --reason ROTATION --out cosigner.sig.json`.
    3. `custody:sign combine --payload move.json --sig owner0.sig.json --cosigner-sig cosigner.sig.json`, then submit as in step 2 above.
    4. Start the deal-engine again only once the manual move has executed: it plans from the balances and knows nothing of a move proposed by hand.
  - Owner 0 declared: the cold key signs instead of owner 0, exactly as in step 2 above.
- Once it holds nothing: the deal-engine retires a ROTATING vault by itself. One left ACTIVE (owner 0 declared) is retired by hand, as in step 3 above.

**Stop everything (Sepolia).**
- Escrow `pause()` and payout `pause()`. Guardians hold `PAUSER_ROLE` on both. Deposits and payouts stop at once.
- **The Safe cannot pause the v2 payout or the v2 escrow.** The deploy grants `PAUSER_ROLE` on both to the guardians only, and with the payout's guard and the escrow's registry set a grant to the Safe waits one registry delay. So a pause is always a guardian's.
- A stolen payer key: the Safe revokes it at once, `revokeRole(PAYER_ROLE, <operator>)` on the payout (revoking a payer or a funder is not delayed), and a guardian pauses meanwhile. A new payer is a scheduled grant (one delay, §4.5).
- Unpausing also needs `PAUSER_ROLE`, so a guardian unpauses, and only once the key holders agree.
- **Stellar** has no pause. The levers there are:
  - declare the hot wallet (permanent);
  - stop the deal-engine.
- **Do not stop the co-signer to stop moves.** It is also the monitor.

**The cold key holder cancels a pending transfer.** One healthy owner is enough.
- **Sepolia:**
  1. `corepack pnpm -s custody:sign build --chain evm --chain-id 11155111 --vault <vault> --kind cancel --id <id from the Proposed page> --owners <owner0>,<owner1>,<owner2> --out cancel.json`. Check the printed digest against the vault's `cancelDigest(id)` on the Read tab.
  2. The cold key signs `cancel.eip712.json`, with `cast wallet sign --ledger --data --from-file cancel.eip712.json` or any wallet that supports `eth_signTypedData_v4`.
  3. `custody:sign combine --payload cancel.json --sig 0x<signature>` prints `cancel(id, sig)`. Submit it from Etherscan, on the vault's Write tab. Anyone may relay it.
- **Stellar:**
  1. `custody:sign build --chain stellar --network testnet --vault <C…> --kind cancel --owner <cold G…> --id <32-byte hex> --valid-until-ledger <latest + 1000> --out cancel.json`.
  2. The cold key signs its entry (Stellar Lab or Freighter, or the printed hash on a Ledger).
  3. `custody:sign combine --payload cancel.json --sig <signed entry> --source <any funded G…> --rpc <url>`, then Stellar Lab: sign with the source, submit.
  - Without the tool: `cancel(owner=<cold G>, id=<32-byte hex>)` on the vault in Stellar Lab, with the cold key as the source.
- A cancelled id reads as spent. If the deal-engine made the move, it records it on its next pass as EXECUTED `already-done:<id>`, although nothing moved: only cancels the engine sends itself are recorded CANCELLED (§9.4, §9.14). Balances come from the chain, so only the label is wrong; note the move id in the incident record.

The Write tab of a vault: the factory deploys every vault with the same bytecode, so Etherscan usually shows a vault as verified ("similar match"). If it does not, verify it (§5.3), or submit through any tool that accepts an ABI.

### 4.3 Rescues

The healthy owners of a vault are the owners nobody has declared. Read them with `healthyOwners()` / `healthy_owners()`.

| Healthy owners | Way out |
|---|---|
| 3 | Normal: the deal-engine (owner 0) and the co-signer. |
| 2 | No rescue is possible: the two healthy owners sign an ordinary `propose` to a fresh vault. If they are owner 0 and the co-signer, the deal-engine does it as usual. If they are the co-signer and the cold key (owner 0 declared), or owner 0 and the cold key (co-signer declared), it is done by hand (§4.2, §4.4). |
| 1 | **Owner rescue**: the one healthy owner alone. |
| 0 | **Multisig fallback** `adminRescue` / `admin_rescue`, co-signed by a **senior guardian**. |

Every rescue:
- goes only to another vault the registry built, listed and active, that is not the vault itself and has **at least 2 healthy owners** (`TargetNotHealthy` / "target vault not healthy" otherwise). Use a vault built after the bad keys were replaced;
- waits the vault delay. `execute` checks the target again;
- can be stopped by any one guardian vetoing its target (`vetoRescueTarget` / `veto_rescue_target`, §4.2): a rescue into a vetoed vault is refused when proposed, and one proposed before the veto is refused at `execute`. Ordinary transfers into that vault are unaffected;
- never goes to a vetoed vault, so pick a target nobody vetoed (`rescueVetoed(to)` / `is_rescue_vetoed(to)` false), or a vault built after any veto;
- an owner rescue can also be cancelled by its one healthy owner. **An admin rescue cannot be cancelled at all:** its vault has no healthy owner left, and `cancel` needs one. The guardian veto is the only way to stop it.

The monitor pages every rescue as URGENT, because the co-signer never signs rescues. **Announce every rescue to all key holders before you submit it**, so nobody vetoes it by mistake.

`custody:sign` (§4.8) builds every rescue. `--salt new` picks a fresh salt, and it prints the id the vault will give the rescue: `transferId(to, amount, salt)` / `transfer_id(to, amount, salt)`, also shown in the `Proposed`/`proposed` page. The amount is usually the vault's whole balance: `balance()` on Sepolia, the SAC `balance(vault)` on Stellar.

**Owner rescue (1 healthy owner).**
- **Sepolia:**
  1. `corepack pnpm -s custody:sign build --chain evm --chain-id 11155111 --vault <stranded vault> --kind rescue --to <target vault> --amount <base units> --decimals 6 --salt new --owners <owner0>,<owner1>,<owner2> --out rescue.json`. Check the digest against `rescueDigest(to, amount, salt)` on the Read tab.
  2. The healthy owner (in practice the cold key) signs `rescue.eip712.json` on its hardware wallet.
  3. `custody:sign combine --payload rescue.json --sig 0x<signature>` prints `proposeRescue(to, amount, salt, sig)`. Anyone submits it on the vault's Write tab.
  4. After the delay, anyone submits `execute(id)` with the printed id.
- **Stellar:**
  1. `custody:sign build --chain stellar --network testnet --vault <stranded C…> --kind rescue --owner <healthy owner G…> --to <target vault C…> --amount <stroops> --salt new --valid-until-ledger <latest + 1000> --out rescue.json`.
  2. That owner signs its entry (Stellar Lab or Freighter, or the printed hash on a Ledger).
  3. `custody:sign combine --payload rescue.json --sig <signed entry> --source <any funded G…> --rpc <url>`, then Stellar Lab: sign with the source, submit.
  4. After the delay, `execute(id)`.

**Multisig fallback (0 healthy owners).**

Allowed only when every owner of the vault has been declared. It needs the multisig **and** a senior guardian:
- The guardian must hold the role for at least a full registry delay, be undeclared, and not be a stamped key.
- Check it with `isSeniorGuardian(addr)` / `is_senior_guardian(addr)`.

The multisig alone cannot do it, and cannot first dismiss the guardians: a guardian's removal takes the guardian-removal delay, 14 days (§4.5), and until then that guardian can veto the target of any rescue.

- **Sepolia:**
  1. Confirm `healthyOwners() == 0` on the stranded vault. Pick the target vault and the amount.
  2. `corepack pnpm -s custody:sign build --chain evm --chain-id 11155111 --vault <stranded vault> --kind admin-rescue --to <target vault> --amount <base units> --decimals 6 --salt new --owners <owner0>,<owner1>,<owner2> --guardian <senior guardian> --out admin-rescue.json`.
     - The domain is `{name: "SettlX reserve vault", version: "1", chainId: 11155111, verifyingContract: <stranded vault>}`.
     - Check the digest against `adminRescueDigest(to, amount, salt)` on the Read tab.
  3. The senior guardian signs `admin-rescue.eip712.json` on their hardware wallet. The tool refuses an owner's signature, and the signature of any guardian but the one named.
  4. `custody:sign combine --payload admin-rescue.json --sig 0x<guardian signature>` prints `adminRescue(to, amount, salt, guardianSig)` and its calldata.
  5. The Safe proposes the call: Safe → New transaction → Transaction Builder → the stranded vault, with the printed calldata as custom data (or the ABI form with the printed arguments). Collect the threshold of signatures and execute. The caller must be a `DEFAULT_ADMIN_ROLE` holder on the registry, that is, the Safe.
  6. Expect the pages `… proposed to move … Co-signed by us: NO`, `RescueProposed` and `AdminRescueCosigned`.
  7. After the delay, anyone submits `execute(id)`. Until then nothing but a guardian vetoing the target can stop it.
- **Stellar:**
  1. `custody:sign build --chain stellar --network testnet --vault <stranded C…> --kind admin-rescue --guardian <senior guardian G…> --admin <admin multisig G…> --to <target C…> --amount <stroops> --salt new --valid-until-ledger <latest + 1000> --out admin-rescue.json`.
  2. The guardian signs their entry (Stellar Lab or Freighter, or the printed hash on a Ledger).
  3. `custody:sign combine --payload admin-rescue.json --sig <guardian's signed entry> --source <admin G…> --rpc <url>`. The admin authorises as the transaction's source, so the tool refuses any other source. It prints the assembled envelope.
  4. Stellar Lab → Sign transaction: the admin signers sign the envelope up to the threshold (2). Submit. Expect the pages `rescue` and `cosigned`.
  5. After the delay, `execute(id)`.
  6. This path has never run outside tests. Rehearse it in the drill (§7).
- **A guardian's AdminRescue signature has no expiry.**
  - It is bound to one vault, target, amount and salt, and works only while that vault has 0 healthy owners.
  - Sign only for a rescue that has been agreed, and that will be submitted at once.
  - Never sign one "for later".

### 4.4 Stamped key incident (the co-signer or cold key leaked or lost)

Only the multisig can declare a stamped key.

1. **Sepolia:** the Safe calls `VaultRegistry.declareCompromised(<key>)`. **Stellar:** the admin calls `declare_compromised(by=<admin G>, who=<key>)`.
   - Until this lands, a stolen stamped key can cancel every pending transfer on every vault (one healthy owner cancels). Declare first.
   - **What the deal-engine does by itself**, from its next reserve pass. It reads both stamped keys of every vault from the registry (owner 1 and owner 2), and treats a vault whose co-signer key or cold key is declared like a delisted one: it is never a refill source and takes no sweep or park, and an ACTIVE one gets a replacement at once, however young, and is set to ROTATING. No "rotate now" is needed. It logs each such vault once per process: `<network>: vault <address> has owner 1 (the co-signer key) declared compromised; no refill out of it and nothing into it, and the engine replaces it; …` (or `owner 2 (the cold key)`, or both), ending with what its money needs (step 5). A key it cannot read stops all moves out of and into that vault for that pass.
   - The replacements can only be built once the stamped pair is rotated (step 3): until then the factory and the registry refuse to build a vault with a declared stamped key, and the engine logs `newVault failed` each pass.
2. Prepare the co-signer change **before** the rotation, so you can apply it the moment the rotation lands:
   - **New cold key:** the new cold address for `SEPOLIA_COLD` and/or `STELLAR_COLD`.
   - **New co-signer:** generate the new keys (§2.2) into new key files, and point `SEPOLIA_COSIGNER_KEY_FILE` / `STELLAR_COSIGNER_SECRET_FILE` at them. (`*_NEXT_COSIGNER` does not help here: a declared co-signer's signatures no longer count on chain. It is for a planned rotation, §4.9.) Keep the same `COSIGNER_AUDIT_PATH`: the log holds the ids already signed, and the monitor matches proposals against it. Shred the old key files only once the old key's vaults are drained.
   - Stop the deal-engine for the rotation. From the moment the new pair is stamped until the co-signer is restarted with it, the co-signer refuses every move into a vault built with the new pair: "destination vault not co-owned by the co-signer and cold key".
   - Prepare the deal-engine's own pair the same way: `RAILS_SEPOLIA_COSIGNER` / `RAILS_SEPOLIA_COLD` and `RAILS_STELLAR_COSIGNER` / `RAILS_STELLAR_COLD` in `services/deal-engine/.env` become the new pair. Until they do, the engine opens no vault with the new pair (`the factory stamps keys that are not SettlX's`), so the replacements of step 1 are never built.
3. Rotate the stamped pair for new vaults:
   - **Sepolia:** the Safe calls `VaultFactory.setKeys(newCosigner, newCold)`. Pass the unchanged key as it is.
   - **Stellar:** the admin calls `set_keys(cosigner, cold)`.
   - Both refuse a declared key. They also protect the new pair, and the old pair stays protected.
   - New vaults get the new pair. Existing vaults keep their owners.
4. Apply the co-signer change at once:
   1. Edit `/etc/settlx-cosigner/env`, then `sudo systemctl restart settlx-cosigner`.
   2. Confirm that the monitor paged `Sepolia factory KeysChanged(cosigner=…, cold=…)` and/or `Stellar registry keys: […]` with the new pair.
   3. Confirm that the restart produced **no** "stamps cosigner … this co-signer is …" mismatch page.
   4. Confirm that `curl …/v1/keys` from the deal-engine host shows the new co-signer addresses, if they changed.
   5. Set the deal-engine's `RAILS_<NET>_COSIGNER` / `RAILS_<NET>_COLD` to the new pair (step 2), and restart it.
   - From then on the old vaults carry a pair that is not the engine's: each is logged, at most once an hour, as `vault <id> carries stamped keys that are not SettlX's (…)`, and it takes nothing and is no refill source, as in step 1. With the co-signer unchanged (cold key declared), the line ends `its owner 1 is still the co-signer, so the engine replaces it and empties it`; with a new co-signer it ends `the co-signer is none of its owners, so whatever it holds is for a human to move` (step 5).
   - A co-signer that knows the new cold key refuses moves into vaults that still carry the old cold key. That is what you want: money only goes into new vaults from now on. The deal-engine sends no sweep or park into an old vault either (step 1).
   - A new co-signer is not an owner of the old vaults, so it cannot co-sign anything out of them.
5. Move each existing vault into a new one:
   - **Cold key declared:** the remaining owners are owner 0 and the co-signer, which is the deal-engine's normal path. The engine drains each old vault into its replacement by ROTATION and retires it once empty, by itself (step 1). Do not move these by hand.
   - **Co-signer declared:** the remaining owners are owner 0 and the cold key. The engine has replaced each old vault (step 1) but cannot drain it: the declared co-signer can no longer sign, and the new one is no owner of the old vaults. Its log says so: `… the engine cannot drain it: its money needs the runbook §4.4 manual drain (owner 0 and the cold key)`. A ROTATION that was already pending into such a vault still lands; the engine logs it, at most once an hour, with the same words. Move each vault with `custody:sign` (§4.8):
     1. Build a `transfer` payload into a vault built with the new pair. On Stellar: `--a <owner 0 G…> --b <cold G…>`.
     2. On the deal-engine host: `custody:sign:host owner0 --payload move.json --out owner0.sig.json`.
     3. The cold key signs, then `combine`, submit, and `execute(id)` after the delay.
     4. The co-signer's monitor pages each one `Co-signed by us: NO`: announce them first.
     5. Once it holds nothing and nothing is pending out of it or into it, the engine retires the vault by itself: it is ROTATING since step 1.
   - **Owner 0 also declared:** the owner rescue in §4.3.

### 4.5 Guardian lifecycle

- **Adding a guardian.**
  - **Sepolia:** the Safe calls `VaultRegistry.grantRole(GUARDIAN_ROLE, who)`, at once. On the payout and on the escrow, a grant waits one registry delay: on each, `scheduleRoleChange(PAUSER_ROLE, who, true)` (paged `RoleChangeScheduled`), then, once due and within 7 days, `applyRoleChange(PAUSER_ROLE, who, true)`. Announce it to the guardians first: an unannounced payout role change is their cue to declare the payout, and an unannounced escrow one their cue to pause the escrow and declare any vault the multisig listed (§4.2).
  - **Stellar:** the admin calls `add_guardian(who)`.
  - Both refuse a protected key, and Stellar also refuses the admin itself.
  - The new guardian becomes senior after a full delay.
  - Every grant is paged as URGENT. A grant nobody planned is how a sleeper guardian would be placed.
- **Removing a guardian takes the guardian-removal delay and cannot be cancelled.** The delay is fixed at deployment: 14 days (1209600 s) by default, never less than three vault delays, and never less than seven days off a test network. Read it with `guardianRemovalDelay()` / `guardian_removal_delay()`.
  - **Sepolia:**
    1. The Safe calls `scheduleGuardianRemoval(who)`. The page `GuardianRemovalScheduled(who, at)` follows.
    2. After `at`, anyone calls `removeGuardian(who)`, within 7 days (`GUARDIAN_REMOVAL_WINDOW`).
    3. `revokeRole(GUARDIAN_ROLE, …)` reverts with `GuardianRemovalIsDelayed`.
    4. A second schedule is refused while the first is live (`GuardianRemovalAlreadyScheduled`), so the date the guardians were paged with stands.
    5. Not carried out within 7 days of `at`, the removal lapses: `removeGuardian` reverts `GuardianRemovalHasLapsed`, anyone may clear it with `expireGuardianRemoval(who)` (page `GuardianRemovalLapsed`), and the Safe must schedule afresh, with a fresh delay and a fresh page (a new schedule over a lapsed one also pages `GuardianRemovalLapsed` first). So a schedule left armed is never an instant removal for a multisig compromised months later.
  - **Stellar:**
    1. The admin calls `remove_guardian(who)`, which only *schedules* it. The page is `grd_rm`, with the due time. A second call panics while the first is live: "removal already scheduled".
    2. Once due, anyone calls `finalize_guardian_removal(who)`, within 7 days. The page is `grd_out`.
    3. Not finalized within 7 days of the due time, it lapses: `finalize_guardian_removal` panics "removal lapsed", anyone may clear it with `expire_guardian_removal(who)` (page `grd_lapse`), and the admin schedules afresh (over a lapsed schedule, `remove_guardian` pages `grd_lapse`, then `grd_rm`).
  - Until it is final, the guardian keeps every power: its veto and its vote.
  - Neither chain can cancel a scheduled removal: anyone carries it out once due, so do not count on the lapse to keep a guardian. To keep the guardian, add them again after removal. They then wait a full vault delay before being senior again.
  - The delay is at most 365 days on both chains (`MAX_GUARDIAN_REMOVAL_DELAY`): a registry with more refuses to deploy.
  - Plan a guardian change two weeks ahead: add the replacement first (senior a day later), then schedule the old guardian's removal.
  - On Sepolia a guardian may also renounce its own role at once.
- **Other role changes on the payout and the escrow (Sepolia).** The same two steps: `scheduleRoleChange(role, account, grant)`, then, from `at` and within 7 days (`SCHEDULE_WINDOW`), `applyRoleChange(role, account, grant)`; `cancelRoleChange` drops one at once. A change not applied within 7 days lapses (`RoleChangeHasLapsed`) and is scheduled afresh. `grantRole` reverts `RoleChangeIsDelayed`, and so does `revokeRole`, except on the payout for `PAYER_ROLE` and `FUNDER_ROLE`: a stolen payer key goes in one transaction. On the escrow every revocation waits, **`SWEEPER_ROLE` included**, so replacing the operator's sweeper key takes one delay: schedule the new grant and the old revocation together, and the engine keeps sweeping with the old key until both apply. A stolen sweeper key can only sweep into listed vaults; a guardian pauses the escrow meanwhile if in doubt. Renouncing stays instant on both.
- **Keeping Soroban records live (TTL).** See §4.6.

### 4.6 Keeping the Soroban records live (TTL), quarterly

Every Soroban entry has a time to live. An entry that is not extended is archived. Since protocol 23 an archived entry is restored on access, not deleted, but every transaction or read that touches it then needs a restore and costs more. An archived `Spent` entry, for example, makes the co-signer's settlement read fail, and it refuses with HTTP 500.

**How the contracts extend their own entries.** Writes call `extend_ttl(30 days, 120 days)`: a write extends an entry to 120 days, **but only when fewer than 30 days remain**. Otherwise it does nothing. This is why calling `add_guardian(who)` again on an existing guardian is not a schedule you can rely on:
- it extends that guardian's record only if the record has fewer than 30 days left;
- on a quarterly cadence it usually does nothing, and the next quarter can then land after the record has expired.

Use `add_guardian` only when a read shows the record under 30 days. It then extends to 120 days, emits no event and leaves seniority unchanged.

**The procedure: the Stellar CLI, every quarter, with the drill (§7).** `stellar contract extend` sends an `ExtendFootprintTTL` operation. It extends the entry to `--ledgers-to-extend` ledgers from now whenever it has fewer than that, so a quarterly run always leaves at least about 30 days of margin. Anyone may pay for it; no admin signature is needed. Check the flags against your installed CLI version.

1. The key of each entry, as XDR. Run from a directory where `@stellar/stellar-sdk` resolves, for example `services/deal-engine`:
   ```bash
   key() { node -e "const {xdr,Address}=require('@stellar/stellar-sdk');console.log(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(process.argv[1]),new Address(process.argv[2]).toScVal()]).toXDR('base64'))" "$1" "$2"; }
   key Guardian G…        # one per guardian
   ```
2. Extend each one (120 days = 2,073,600 ledgers):
   ```bash
   stellar contract extend --id <registry C…> --key-xdr "$(key Guardian G…)" \
     --durability persistent --ledgers-to-extend 2073600 --source <any funded account> --network testnet
   ```
3. The entries to extend:

   | Contract | Entry | Key XDR | Why it matters |
   |---|---|---|---|
   | registry | `Guardian(g)` for every guardian | `key Guardian <g>` | Guardian powers and seniority. |
   | registry | `GuardianRemoval(g)` while a removal is scheduled | `key GuardianRemoval <g>` | The removal's due time. |
   | registry | `Protected(<co-signer>)`, `Protected(<cold>)`, plus every earlier pair after a rotation | `key Protected <addr>` | Only the admin may declare these. |
   | registry | `Creator(<sponsor>)` | `key Creator <sponsor G>` | The deal-engine's right to build vaults. |
   | registry | **`Entry(<hot wallet>)`** (the treasury G) | `key Entry <treasury G>` | Written **once**, by the constructor, and never again. It makes the hot wallet a destination. |
   | registry | **`Entry(<vault>)`** for every live vault | `key Entry <vault C…>` | The vault's listing (`is_vault`, `is_destination`). |
   | registry | **`FromRegistry(<vault>)`** for every live vault | `key FromRegistry <vault C…>` | "Built by this registry", checked by the co-signer, rescues and `retire_vault`. |
   | registry | `Compromised(addr)` for every declared address | `key Compromised <addr>` | The declaration. |
   | registry | **`Vetoed(<vault>)`** for every vetoed vault | `key Vetoed <vault C…>` | The veto: it must outlast every rescue it stops. |
   | registry and every live vault | the contract instance (config, owners, delay) | none: `stellar contract extend --id <C…> --durability persistent --ledgers-to-extend 2073600 …` with no key | The registry's instance is also extended on each `create_vault`; a vault's on each `propose`. |
   | code | both wasm entries | `stellar contract extend --wasm-hash <hash> --ledgers-to-extend 2073600 …` | `vaultWasmHash` is in `custody-stellar.json`; the registry's hash comes from its upload. |

   A pending guardian vote (`CompromiseVote(addr)`) counts for one delay only and needs no extension. A vault's `Pending(id)` and `Spent(id)` are extended when written. Extend the recent `Spent` ids of open refills too, if a vault has been idle for months.
4. Check: read `liveUntilLedgerSeq` with `getLedgerEntries` (Lab → RPC methods) for a sample of the entries above. Each should be about 120 days ahead.

### 4.7 A guardian's second watcher

The co-signer's monitor is one process on one host. A guardian can run the same monitor on their own machine, with no keys, paging that guardian directly. It keeps paging when the co-signer host is down or taken, and it depends on nothing SettlX runs.

**Where.** A machine or small VPS the guardian controls and keeps on. It is not the co-signer host or the deal-engine host, and it needs no Tailscale access: it only reads the chains.

**Install.** The same layout as §2.1: SettlX at the reviewed commit with the private blockchain repo beside it, then `corepack pnpm install --frozen-lockfile` and `corepack pnpm --filter @settlx/shared build`.

**Environment file**, mode `0600`, from `services/cosigner/.env.example`:
- `COSIGNER_WATCH_ONLY=1`. In this mode there is no listener, no HMAC key, no signing key and no limit. A `*_FILE` key variable is refused, so the watcher can never sign. `COSIGNER_HOST`, `COSIGNER_PORT` and the `*_PER_MOVE`/`*_PER_24H`/`*_HOT_CEILING` limits are not read.
- `COSIGNER_AUDIT_PATH`: a path in a directory the watcher owns. It keeps its cursors next to it; the log itself stays empty.
- `ALERT_WEBHOOK_URL`: **the guardian's own** channel, any endpoint that takes `POST {"text": "…"}` (a Slack or Mattermost incoming webhook, or a small relay to ntfy or Telegram).
- `HEARTBEAT_URL`: **the guardian's own** dead-man check (§2.7), alerting that guardian, so they know when their own watcher stops.
- `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM` and `ALERT_SMTP_URL_FILE` (§2.8): **the guardian's own** mailbox and SMTP account. The watcher emails every page it sends.
- `SEPOLIA_RPC` and `STELLAR_RPC`: **the guardian's own** provider accounts, not the co-signer's and not the deal-engine's. Each a single node, not a load-balanced endpoint, and the Stellar one returning `closeTime` from `getLatestLedger` (§2.1).
- `MONITOR_MAX_HEAD_AGE_SECS` (default 600), `MONITOR_STALL_MINUTES` (default 30) and `MONITOR_POLL_FAIL_MINUTES` (default 5): as on the co-signer, so a frozen or failing RPC pages and stops the heartbeat.
- The contract addresses, `SEPOLIA_COLD`/`STELLAR_COLD`, `STELLAR_HOT`, `STELLAR_PASSPHRASE` and `PAYOUT_ALERT_ABOVE`: the same values as the co-signer's. Take the addresses from the table in §4 and check them on Etherscan and Stellar Expert, never from a SettlX page.
- `SEPOLIA_START_BLOCK`: **at or before the registry's deploy block**, always. The watcher learns the vaults to watch from the registry's and the factory's logs from that block on (`<COSIGNER_AUDIT_PATH>.sepolia-vaults`, §2.4); a later block leaves earlier vaults unwatched, silently. It pages the history from there once.
- `STELLAR_START_LEDGER`: the deploy ledger to page the history once, or a recent ledger. The public Soroban RPC keeps about 7 days of events.

**Run it** with a unit like §2.4, under the guardian's own user and with their env file: same `ExecStart`, no `ReadWritePaths` beyond the cursor directory. The log line at start is `watch-only monitor: no keys, no listener`. Check that the guardian's heartbeat check shows a first ping.

**What it pages differently:**
- **Proposals.** The watcher has no copy of the co-signer's audit log, so it cannot tell whether the co-signer signed a proposal. It pages every proposal at low priority as `… proposed to move … Co-signed by us: not checked (watch-only).`. The "Co-signed by us: NO" signal (§8) comes only from the co-signer's monitor. If the co-signer's heartbeat check is down, treat every proposal the watcher pages as unverified: look up the `propose` transaction, and if nobody announced the move, declare `to` before the run time (§4.2).
- **Executions.** The same: the watcher cannot tell whether the co-signer signed an execution, so it pages every one at low priority as `… moved … Co-signed by us: not checked (watch-only).`, with no URGENT. The `Co-signed by us: NO` signal comes only from the co-signer's monitor. For an execution you did not expect, compare with the co-signer's page for the same `proposal id`: if that one is routine, this is routine. If the co-signer's heartbeat check is down, look up the execution's transaction and the `propose` before it, and treat an unannounced one as `Co-signed by us: NO` (§4.4). Receipts (`received …`) page the same as in §8.
- **No key check at start.** It has no keys to compare. `KeysChanged` and `keys` events still page.
- Everything else pages exactly as in §8: registry and factory events, rescues, the payout and escrow, the float, stalls and retention gaps.

### 4.8 Manual signing: `custody:sign`

`custody:sign` (`services/deal-engine/src/rails/reserves/manual-sign.ts`) builds the exact proposal a vault expects, signs it with a key file, and combines the signatures into the submission. **It never sends a transaction.** A person submits what it prints, on Etherscan, through the Safe, or in Stellar Lab.

- **Where it runs.** Any machine with a reviewed SettlX checkout and `corepack pnpm install --frozen-lockfile` (the layout of §2.1). It reads no `.env`, no database and no SettlX service, so each key holder runs it on their own machine. Run it from `services/deal-engine` as `corepack pnpm -s custody:sign <command> …`.
- **Keys.** Only from `--key-file <path>`, never from the environment. On Linux and macOS a key file that any other user can read is refused: `chmod 600` it. The key is never printed. A hardware wallet signs the files the tool writes instead (below).
- **Files.** The tool never overwrites a file. Pass payloads between people as files. Whoever reads one re-derives it from its fields and refuses it if it was edited. Before anyone signs, compare the printed `digest` (EVM) or each signer's `preimage hash` (Stellar) over a second channel, such as a call.
- **Owner order** on both chains: owner 0 = server key (the deal-engine's), owner 1 = co-signer, owner 2 = cold key.

| Command | What it does |
|---|---|
| `build` | Prints the proposal for review and writes the payload. EVM: the EIP-712 typed data and digest of `Transfer`, `Rescue`, `AdminRescue` or `Cancel`, plus `<out>.eip712.json` for a wallet. Stellar: the Soroban call and one unsigned authorisation entry per signer, with the preimage and its hash. `--kind transfer\|rescue\|admin-rescue\|cancel`; `--salt new` picks a fresh salt. |
| `show --payload <file>` | Checks a payload again and prints it. |
| `sign --payload <file> --key-file <file> --out <sig.json>` | Signs with a key file: an EVM private key (hex) or a Stellar secret (`S…`). Refuses a key the payload does not ask for. |
| `combine --payload <file> --sig … [--sig …] [--cosigner-sig …]` | Checks each signature against the payload and prints the submission. A signature given as `--cosigner-sig` must be the co-signer's: owner 1 on EVM (the payload needs `--owners`), `b` on Stellar; on EVM it goes in as `sigB`. EVM: the vault function, its arguments and its calldata. Stellar: a transaction envelope (`--source <G…>`, and `--rpc <url>` or `--sequence <n>`). |

**EVM (Sepolia, chain id 11155111).**
1. Build the payload. Pass `--owners`, read from the vault on Etherscan (`owner0()`, `owner1()`, `owner2()`), and every signature is then checked against the vault's owners:
   ```bash
   corepack pnpm -s custody:sign build --chain evm --chain-id 11155111 --vault <vault> --kind transfer \
     --to <destination> --amount <base units> --decimals 6 --salt new --owners <owner0>,<owner1>,<owner2> --out move.json
   ```
   `--amount` is in the token's own base units and `--decimals` is the token's `decimals()` on the explorer (Sepolia's test USDC: 6; BNB Smart Chain testnet's token: 18). The review prints the amount in tokens, as `/v1/rails/reserves` shows it: check the two agree before anyone signs.
2. Check the printed digest against the vault's own view on Etherscan's Read tab: `transferDigest`, `rescueDigest`, `adminRescueDigest` or `cancelDigest`, as printed.
3. Each signer signs:
   - a hardware wallet: `cast wallet sign --ledger --data --from-file move.eip712.json`, or any wallet with `eth_signTypedData_v4`. Pass the `0x…` signature it prints straight to `combine`;
   - a key file: `custody:sign sign --payload move.json --key-file <file> --out cold.sig.json`.
4. `custody:sign combine --payload move.json --sig <file or 0x…> --sig <file or 0x…>` prints the function (`propose`, `proposeRescue`, `adminRescue` or `cancel`), its arguments, the id and the calldata. Submit on the vault's Etherscan Write tab (anyone may send). An `adminRescue` goes through the Safe, with the calldata as custom data.
5. After the delay, anyone submits `execute(id)` with the printed id.

A signature the co-signer gave (`custody:sign:host cosigner`, below, or a stored `rail_vault_moves.signed`) goes in as `--cosigner-sig`, never as a plain `--sig`: only then is it checked to be the co-signer's (owner 1 on EVM, `b` on Stellar). The same holds in the Stellar `combine` below.

**Stellar.**
1. Build the payload:
   ```bash
   corepack pnpm -s custody:sign build --chain stellar --network testnet --vault <C…> --kind transfer \
     --a <G…> --b <G…> --to <C…> --amount <stroops> --salt new --valid-until-ledger <ledger> --out move.json
   ```
   - `--valid-until-ledger` is the last ledger at which the signatures hold: read the current ledger on Stellar Expert. When the co-signer signs, it must be at most the latest ledger + 120 (~10 minutes), so the whole ceremony runs within that window.
   - Rescue: `--kind rescue --owner <G…>`. Admin rescue: `--kind admin-rescue --guardian <G…> --admin <admin multisig G…>`. Cancel: `--kind cancel --owner <G…> --id <hex>`.
2. Each signer signs its own entry:
   - a key file: `custody:sign sign --payload move.json --key-file <file holding the S… secret> --out <sig.json>`;
   - Stellar Lab or Freighter (auth-entry signing): pass the signed entry XDR;
   - a Ledger, over the printed preimage hash: pass `G…:<128 hex characters>`.
3. `custody:sign combine --payload move.json --sig … --sig … --source <G… that pays the fee> --rpc <Soroban RPC URL>`:
   - it simulates the call (a read: nothing is sent), which also checks every signature on the network, and prints the assembled envelope;
   - then Stellar Lab → Sign transaction with the source account → Submit.
   - Without `--rpc`, pass `--sequence <the source's current sequence number>`. That envelope is not simulated: run `stellar tx simulate` on it before signing it.
4. After the delay, `execute(id)` with the printed id.

**The deal-engine host's part: `custody:sign:host`** (`host-sign.ts`). It runs only on the deal-engine host, and loads its `.env`:
- `corepack pnpm -s custody:sign:host owner0 --payload move.json --out owner0.sig.json` signs as the vault's owner 0.
  - The key comes from `rail_vault_keys` and is decrypted in memory for that vault only.
  - It is checked against the vault's recorded owner 0, and against the payload's `--owners` when given.
  - It is never written or printed.
  - Refused for an admin rescue and for a retired vault.
- `corepack pnpm -s custody:sign:host cosigner --payload move.json --reason ROTATION|REFILL|SPREAD --out cosigner.sig.json` asks the co-signer once, through the same signed request a reserve pass makes.
  - Its policy decides (§3).
  - Transfers only. On Stellar the co-signer must be `--b`.
  - The answer is checked like any other signature before it is written.
- Both write signature files for `custody:sign combine`. Pass the co-signer's as `--cosigner-sig`, so its role is checked too.

### 4.9 Replacing the co-signer (planned)

For a co-signer key that is due for replacement but has **not** leaked or been lost. A leaked or lost one is §4.4. The current co-signer empties its own vaults into vaults its successor co-owns, through the deal-engine's ordinary rotation.

The variables, per chain, in `/etc/settlx-cosigner/env`:
- `SEPOLIA_NEXT_COSIGNER` / `STELLAR_NEXT_COSIGNER`: the next co-signer's address.
- `SEPOLIA_NEXT_COLD` / `STELLAR_NEXT_COLD` (optional): the next cold key, only if the cold key changes at the same time.

While they are set, the co-signer also signs a **ROTATION** into a listed, undeclared vault the registry built whose owner 1 is the next co-signer and whose owner 2 is the cold key or the next cold key. Never a REFILL or a SPREAD into one. The service refuses a next co-signer equal to itself or to the cold key, a next cold key without a next co-signer, and either variable on a watch-only monitor. Its start log names the next pair.

1. **New keys.** On the co-signer host, generate the new keys as in §2.2, but into new files: `/etc/settlx-cosigner/keys/sepolia.next` and `stellar.next`. Print their addresses. Do not point the service at them yet. Back them up as in §2.2.
   - The next co-signer, and the next cold key if it changes, must not be a Safe owner, a Stellar admin signer or a guardian on either chain, exactly as for the current pair (§1). The deploy scripts and the registries check this only for the pair stamped at deployment. `custody:check` reports a Safe owner or Stellar admin signer that is a live vault's owner 1 or owner 2 once the next pair's vaults exist (step 3), but not a guardian. Check the next pair against §1 by hand now, before anything is stamped.
2. **Announce the next pair.** Set `SEPOLIA_NEXT_COSIGNER`, `STELLAR_NEXT_COSIGNER` (and the `*_NEXT_COLD` variables if the cold key changes), then `sudo systemctl restart settlx-cosigner`. Check the start log line `… also signs ROTATIONs into vaults of the next co-signer …`. A second key holder reviews the change, as for a limit (§3).
   - Set the same pair in the deal-engine's `.env`, `RAILS_SEPOLIA_NEXT_COSIGNER`, `RAILS_STELLAR_NEXT_COSIGNER` (and `RAILS_<NET>_NEXT_COLD`), and restart it. Without them the engine opens no vault once the next pair is stamped (step 3), and sends nothing into one.
3. **Stamp the next pair.** On Sepolia the Safe calls `VaultFactory.setKeys(<next co-signer>, <cold or next cold>)`; on Stellar the admin calls `set_keys(cosigner, cold)`. Expect the pages `KeysChanged` / `keys`. From now on every new vault, rotation replacements included, is built with the next pair.
   - The current co-signer is not an owner of these new vaults: until step 5, a refill out of one is refused (`not an owner of this vault`), as is a spread into one. Refills come out of the old vaults meanwhile. Keep the window short.
   - A restart of the co-signer in this window pages a key mismatch. That is expected until step 5.
4. **Drain the old vaults.** In the deal-engine's reserves panel, rotate each rail now (`POST /v1/rails/reserves/<network>/rotate`).
   - Every ACTIVE vault gets a replacement built with the next pair, and its balance follows after the vault delay (24 h). The co-signer signs those ROTATIONs because of step 2.
   - A vault the deal-engine does not rotate (owner 0 declared) is moved by hand (§4.2, §4.8), into a vault built with the next pair. A delisted vault whose owner 0 is healthy is rotated by the deal-engine like the others (§4.2): do not also move it by hand.
   - Wait until every old vault is RETIRED and empty, in the reserves panel.
   - **`custody:check` does not exit 0 in this window, and that is expected.** It compares every live vault with the pair the factory / registry now stamps. So from step 3 until each old vault is retired, it reports `vault … owner 1 is not the co-signer` for every old vault, and `owner 2 is not the cold key` too if the cold key changes. Any other finding is a real one. Once no old vault is live it must exit 0 again; check that after step 5.
5. **Switch.**
   1. Point `SEPOLIA_COSIGNER_KEY_FILE` / `STELLAR_COSIGNER_SECRET_FILE` at the new files.
   2. Set `SEPOLIA_COLD` / `STELLAR_COLD` to the next cold key if it changed.
   3. Remove the `*_NEXT_*` variables.
   4. `sudo systemctl restart settlx-cosigner`. Keep the same `COSIGNER_AUDIT_PATH`.
   5. In the deal-engine's `.env`: `RAILS_<NET>_COSIGNER` (and `RAILS_<NET>_COLD` if it changed) become the next pair, the `RAILS_<NET>_NEXT_*` variables go, and the deal-engine restarts.
   6. Confirm that there is no key mismatch page, and that `curl …/v1/keys` from the deal-engine host shows the new addresses.
6. **Old keys.** Shred the old key files once every old vault is retired with nothing in it. Until then, keep them sealed: they are still owner 1 of any old vault left.

---

## 5. Cut-over

> **NOT PERFORMED. To be executed by the SettlX team after review.**
> Nothing in this section has been run against any network or server. The commands follow the code at the reviewed commit. Read them against the code you deploy.

**Deploy the custody contracts in full, on both chains, from the reviewed commits.** A registry deployed from an earlier commit of this branch (a rehearsal, a drill set) has no `rescueVetoed` / `is_rescue_vetoed`, no guardian vote and no removal lapse, and an earlier payout has no schedule: a vault built from the current code asks its registry `rescueVetoed`, so it cannot run a rescue against an old registry. Never mix generations: Sepolia registry, factory, payout and escrow (§5.3), and the Stellar registry with its vault wasm (§5.4), are all deployed again. Earlier v2 sets are abandoned, not migrated.

### 5.0 Hard gate: a testnet rehearsal before any live migration

**Do not run `custody:migrate` against the live deployment until this rehearsal has passed and its record is filed.**

Why the gate exists:
- `migrate-custody-v2.ts` has passed its unit tests (23 tests against simulated contracts).
- Its `main()` wiring has never run against a real RPC: nonce managers, chain id, real `DealRepository`, the v2 drivers.
- Nor has `legacyStellarTransfer`. It is a SAC `transfer` invoked with an old classic multisig vault account as source, signed by two of its legacy keys and fee-bumped by the sponsor.
- `custody:stellar:deploy` has not run live either. Its fixed fee of 100 × base fee may be too low for a wasm upload.

The rehearsal:

1. **A disposable copy, nothing shared with live.**
   - Its own checkouts (below), its own `.env` and its own Postgres database.
   - Its own Sepolia keys (a rehearsal deployer that also serves as the operator, as the v1 scripts assume) and its own Stellar rail accounts.
   - `MIGRATE_CUSTODY_STATE` pointing at its own state file.
   - Its own co-signer instance with throwaway keys and its own audit log. It may run on the co-signer host as a second unit, on another port and data directory.
   - `sepoliaRail()` pins chain id 11155111, so the Sepolia half must run on Sepolia, not Hardhat.
2. **A v1 legacy set built the way the live one was.** The live legacy set came from three v1 scripts:
   - `deploy-origin-sepolia.ts`: test USDC, FeeVault, Treasury (24 h), the first escrow and the first payout;
   - `deploy-reserves-sepolia.ts`: the first registry and a second escrow. It is gone from the reviewed private blockchain commit (deleted in `6924ae2`: run at a current commit it would leave its deployer sole admin of a current registry), so run it only from the `3d6a82d` worktree below;
   - SettlX `migrate-sepolia.ts`: a governance-owned registry, payout and escrow.

   Rebuild it in a scratch directory `R`, from the pre-v2 commits: private blockchain `3d6a82d` and SettlX `0c4e59b`. The private blockchain worktree is named `private blockchain` and sits beside the SettlX one, so that `@settlx/shared`'s `link:../../../private blockchain/packages/core` resolves to it:
   ```bash
   R=/home/apps/rehearsal
   git -C "<private blockchain repo>" worktree add "$R/private blockchain" 3d6a82d
   git -C "<SettlX repo>" worktree add "$R/SettlX" 0c4e59b

   cd "$R/private blockchain"
   npm ci && npx hardhat compile && (cd packages/core && npm run build)
   # Each script uses its own ethers provider; `hardhat run` only supplies TypeScript.
   SEPOLIA_KEY_FILE=$R/old-deployer.key SEPOLIA_RPC=<rpc> npx hardhat run scripts/deploy-origin-sepolia.ts
   SEPOLIA_KEY_FILE=$R/old-deployer.key SEPOLIA_RPC=<rpc> VAULT_DELAY_SECS=300 npx hardhat run scripts/deploy-reserves-sepolia.ts
   #   -> origin-sepolia.json: token, feeVault, treasury, redemptionPayout, depositEscrow (2nd), depositEscrowPrevious (1st), vaultRegistry

   cd "$R/SettlX"
   corepack pnpm install --frozen-lockfile && corepack pnpm --filter @settlx/shared build
   cd services/deal-engine
   # .env: DATABASE_URL (a NEW database), DATA_ROOT_KEY and JWT_SECRET (fresh), and the
   #   RAILS_SEPOLIA_RPC, _KEY (the old deployer key), _TOKEN, _TREASURY, _FEE_VAULT,
   #   _PAYOUT, _ESCROW, _REGISTRY, _START_BLOCK and _TEST_TOKEN=1 values from
   #   origin-sepolia.json, plus RAILS_VAULT_DELAY_SECS=300
   corepack pnpm --filter @settlx/deal-engine db:migrate
   corepack pnpm --filter @settlx/deal-engine rails:stellar:setup   # fresh testnet sponsor, treasury, fee and issuer accounts, appended to .env
   CHAIN_ARTIFACTS="$R/private blockchain/artifacts/contracts/origin" REGISTRY_DELAY_SECS=60 \
     npx tsx src/rails/reserves/migrate-sepolia.ts
   #   -> appends RAILS_SEPOLIA_GOVERNANCE_KEY to .env, prints the new REGISTRY, PAYOUT and ESCROW
   ```
   Then:
   1. Put the printed values into `.env`. Keep the replaced registry, payout and escrow addresses: they are the older legacy generations the migration must also see.
   2. Start this old build (`corepack pnpm --filter @settlx/deal-engine dev`). Feed reserves until its planner has opened and funded **one** v1 vault on Sepolia and **one** v1 classic-account vault on Stellar testnet: deposit test USDC through the app, or call `POST /v1/rails/reserves/<network>/rotate`. The old deployer holds the test token's `MINTER_ROLE`.
   3. Mint some test USDC straight into the Treasury, so its 24 h path runs.
   4. Stop the old build.
   5. Compare the generations with what the live `.env` names. If live has an escrow generation this sequence does not make, add it.
3. **Move the rehearsal checkouts to the reviewed commits**, and deploy v2 for the rehearsal:
   - `git -C "$R/SettlX" checkout <reviewed SettlX commit>` and `git -C "$R/private blockchain" checkout <reviewed private blockchain commit>`;
   - reinstall, rebuild `@securex/core` and `@settlx/shared`, then `db:migrate`;
   - deploy v2 as in §5.3 and §5.4, after their prerequisites (§5.1). A short delay is allowed on these test chains, with `RAILS_ALLOW_SHORT_DELAYS=1` (exactly) on both deploys: `VAULT_DELAY_SECS` for the EVM deploy, `RAILS_VAULT_DELAY_SECS` for the Stellar deploy. Without the opt-in, a vault delay below 24 h is refused before anything is sent. `GUARDIAN_REMOVAL_DELAY_SECS` may shorten the guardian-removal delay for both deploys (test networks only, at least three vault delays; below 14 days both deploys also need `RAILS_ALLOW_SHORT_DELAYS=1`, exactly), or leave it at 14 days;
   - set up the `.env` as in §5.6, with `DEPLOYER_KEY_FILE=$R/old-deployer.key`.

   **Effort.** Plan about two engineer-days to build the v1 set, the database, the second co-signer and the funding: Sepolia ETH for three keys, friendbot for the Stellar accounts. Then at least 1.5 days elapsed for the migration itself: the v1 vault delay (300 s), the old registry delay (60 s), the Treasury's fixed 24 h and the v2 delays. Debugging paths that have never run can add more. Book a calendar week.

   Remove the worktrees when done: `git worktree remove "$R/SettlX"` and the same for `"$R/private blockchain"`, from each repo.
4. With the rehearsal deal-engine stopped, run `corepack pnpm --filter @settlx/deal-engine custody:migrate` repeatedly until it prints `done`. Record every transaction hash.
5. Run `corepack pnpm --filter @settlx/deal-engine custody:check`.
   - With a short delay, set `CUSTODY_MIN_DELAY_SECS` to it. It is honoured only on Sepolia, Hardhat 31337/31338 and Stellar testnet; anywhere else it is itself a finding. While it is honoured, the guardian-removal delay need only be three registry delays, not 14 days.
   - `CUSTODY_SKIP_NETWORKS` (comma-separated: `ethereum-sepolia`, `stellar-testnet`) skips a network. Use it only when rehearsing one chain at a time.
   - Either opt-in prints `WARNING: REHEARSAL: <var> is set; this run is not an acceptance result`. The verdict line ends with `-- REHEARSAL (<vars> set): not an acceptance result`.
   - **Neither opt-in is ever set for the live acceptance (§6.3).**
6. Pass criteria:
   - the migration printed `done`;
   - `custody:check` exits 0 with `PASS` (marked REHEARSAL);
   - the old Stellar vault account holds 0 stroops, and its v2 vault contract holds exactly what it held;
   - the legacy contracts read paused, with no role left to the governance, deployer or operator key;
   - the legacy key rows are gone;
   - Deploy-time behaviour checked by hand:
     - the Soroban deploy returned the registry address;
     - the wasm uploads fit the fee;
     - `custody-stellar.json` was written.
7. **The incident tooling, on the rehearsal set.** None of it has run against a network. Each of these must work, with its outputs in the record:
   - `custody:sign` on EVM: a `transfer` signed by the cold key (hardware wallet) and the co-signer (`custody:sign:host cosigner`, passed as `--cosigner-sig`), proposed and executed; and a `cancel` by the cold key alone;
   - `custody:sign` on Stellar: the co-signer + cold-key ceremony of §4.2 step 2, from `build` to submission **inside the 120-ledger window** (~10 minutes), timed;
   - an owner rescue (`--kind rescue`, §4.3) through to `execute`;
   - the dead-man alert: stop the rehearsal co-signer and confirm that the heartbeat service's "down" alert arrives within period plus grace (§2.7), and that it recovers after the restart;
   - a watch-only watcher (`COSIGNER_WATCH_ONLY=1`, §4.7) on a separate machine: it starts, pages a proposal as `Co-signed by us: not checked (watch-only)`, and pings its own heartbeat;
   - a forced re-broadcast (§9.4): make one Sepolia refill's broadcast fail after the co-signer signed (for example, the operator without gas), and confirm that the next pass re-broadcasts it with the stored co-signature and does not ask the co-signer again (the audit log shows one signature);
   - a delisting, per chain: two guardians declare a funded rehearsal vault itself (a vote, then the second vote within the delay, §4.2), and the deal-engine, on its own, stops refilling from it, opens a replacement, drains the vault into it by ROTATION (co-signed by the co-signer) and retires it once empty, with no manual move;
   - a veto, per chain: a guardian vetoes a rehearsal vault, and an owner rescue into it is refused while an ordinary transfer into it still runs;
   - a payout schedule (Sepolia): the Safe schedules a cap raise, the monitor pages `MaxPayoutScheduled`, and `setMaxPayout` is refused before it is due and applies after;
   - a stuck move cancelled by the engine (§9.14): two guardians declare the target vault of a pending engine ROTATION, and once its delay is over the engine cancels it with owner 0 and records it CANCELLED (`cancelled by the engine (<tx>): its destination is declared compromised`).
8. File the record (tx hashes, outputs, any fixes made) with the review. Any code fix restarts the gate.

### 5.1 Prerequisites

1. §1 filled in. Cold-key and guardian hardware wallets exist, their addresses are noted, and they are funded with Sepolia ETH and testnet XLM.
2. The Safe exists on Sepolia (threshold 2, at least three owners). The Stellar admin multisig exists (2/2/2, master weight 0, at least three weight-1 signers: 2-of-3).
3. The co-signer host is built (§2.1–§2.4) and the keys are generated (§2.2). It is **not started yet**: at start it reads the factory and registry, which do not exist yet. Its public addresses are noted.
4. Private blockchain: `hardhat.config.ts` defines the `sepolia` network only when `SEPOLIA_RPC_URL` is set (chain id 11155111). Its `accounts` come from `SEPOLIA_DEPLOYER_KEY` in the environment, and it has none when that is unset: `deploy-custody-v2.ts` signs with its own `DEPLOYER_KEY_FILE` and needs none. For `npx hardhat verify --network sepolia …` (§5.3), set `ETHERSCAN_API_KEY` in the environment; the config names an Etherscan key only then. Neither is in the repository.
5. **On `usecert-vps`, before the Stellar deploy (§5.4):**
   - the reviewed SettlX commit is checked out beside the old one (do not replace the running build yet), installed (`corepack pnpm install --frozen-lockfile`), and `@settlx/shared` is built;
   - the Soroban wasm is built in that checkout. From `contracts/`, run `stellar contract build`, or `cargo build --release --target wasm32v1-none -p vault-registry -p reserve-vault`. This gives `contracts/target/wasm32v1-none/release/{reserve_vault,vault_registry}.wasm`, the deploy script's default `WASM_DIR`. If you build elsewhere, copy both files over and set `WASM_DIR`;
   - `custody:stellar:deploy` runs from that checkout's `services/deal-engine`, with a copy of the live `.env` (it needs the Stellar rail variables).
6. **Where the token addresses come from:**
   - `TOKEN` for the EVM deploy and the co-signer's `SEPOLIA_TOKEN`: the deal-engine's `RAILS_SEPOLIA_TOKEN`, the same test USDC the legacy set uses.
   - The co-signer's `STELLAR_ASSET_CONTRACT`: the Stellar Asset Contract of the rail asset `RAILS_STELLAR_ASSET_CODE` (default `USDC`) : `RAILS_STELLAR_ASSET_ISSUER`. Get its id with `stellar contract id asset --asset USDC:<issuer G> --network testnet`, or `node -e "const s=require('@stellar/stellar-sdk');console.log(new s.Asset('USDC','<issuer G>').contractId(s.Networks.TESTNET))"`. It is the same id `custody:stellar:deploy` passes to the registry as its token.
   - The SAC must exist on the ledger, because the v1 vaults were classic accounts and may never have used it. Check with `getLedgerEntries`, or deploy it with `stellar contract asset deploy --asset USDC:<issuer G> --source <sponsor> --network testnet`. If it already exists, the deploy simply fails and changes nothing.
7. A **fresh** v2 deployer key in a file (mode 0400), funded with Sepolia ETH. It ends holding nothing. Do not reuse the legacy deployer key: that one is `DEPLOYER_KEY_FILE` for the migration (§5.7).
8. **The operator must not be the old deployer.** The v1 scripts deployed with the operator key, so on a v1 set the address of `RAILS_SEPOLIA_KEY` is usually the old deployer's (on the devnet it was: `0xE02b…1021`). Compare the two addresses before the deploy. If they are equal:
   - `CUSTODY_FORBIDDEN_ADDRESSES` names the old deployer (§5.6), and §5.3 grants the operator `CREATOR_ROLE`, `SWEEPER_ROLE` and `PAYER_ROLE` on v2. So `custody:check` fails with `forbidden address <operator> holds CREATOR_ROLE on the factory`, and the same for `SWEEPER_ROLE` on the escrow and `PAYER_ROLE` on the payout.
   - The old deployer key also held admin on every legacy contract, and copies of it may sit in more files than anyone remembers.
   - **Live: a fresh operator key.** Generate it (mode 0400, funded with Sepolia ETH), pass its address as `OPERATOR` in §5.3, and set `RAILS_SEPOLIA_KEY` to it in §5.6. The old key stays only as `DEPLOYER_KEY_FILE`: the migration renounces what it holds on the legacy contracts (phase 5), and its file is shredded in §6. With a test token (`RAILS_SEPOLIA_TEST_TOKEN=1`) the operator mints, so have the old key grant the new operator `MINTER_ROLE` on the test token before its file is shredded.
   - **Rehearsal (§5.0) or devnet only: keep the shared key**, and leave its address out of `CUSTODY_FORBIDDEN_ADDRESSES`. `custody:check` still verifies that no operator key is admin of a v2 contract. Note the choice in the rehearsal record.
9. Check the legacy Treasury's token holdings on Etherscan.
   - The migration moves only the rail token. Move any other token out by hand **before** the first `custody:migrate`, because phase 5 renounces the Treasury's admin.
   - The v1 FeeVault is not touched by the migration. Decide whether v2 reuses it (`FEE_VAULT`) or it is emptied separately.

### 5.2 Order

| Step | Where |
|---|---|
| 5.3 Deploy v2 on Sepolia | workstation, private blockchain repo |
| 5.4 Deploy on Stellar testnet and let the admin multisig sign | `usecert-vps` (`services/deal-engine`), then Stellar Lab |
| 5.5 Configure and start the co-signer | co-signer host |
| 5.6 Point the deal-engine at v2 | `usecert-vps` |
| 5.7 Migrate | `usecert-vps` |
| §6 Cleanup and acceptance | both |

The co-signer reads the factory and the registry at start, so it starts after the deploys. The deploys take its addresses from §2.2.

### 5.3 Sepolia: deploy custody v2

```bash
cd "<private blockchain>"
SEPOLIA_RPC_URL=<Sepolia RPC URL> DEPLOYER_KEY_FILE=/path/to/fresh-v2-deployer.key \
CUSTODY_ADMIN=0x<Safe> COSIGNER=0x<co-signer, §2.2> COLD=0x<cold key> \
GUARDIANS=0x<g1>,0x<g2> OPERATOR=0x<address of RAILS_SEPOLIA_KEY> \
TOKEN=0x<Sepolia USDC> FEE_VAULT=0x<fee vault> MAX_PAYOUT=25000 \
npx hardhat run scripts/deploy-custody-v2.ts --network sepolia
```

- **Inputs.** `VAULT_DELAY_SECS` defaults to 86400; leave it. Set, it must be a positive whole number of seconds (an empty value is refused, not read as 0), and below 86400 it is accepted only on a test chain with `RAILS_ALLOW_SHORT_DELAYS=1`, exactly; `deployCustodyV2` checks the same floor itself, whoever calls it. `GUARDIAN_REMOVAL_DELAY_SECS` is unset, so the guardian-removal delay is 14 days; the script accepts it only on a test chain, below 14 days only with `RAILS_ALLOW_SHORT_DELAYS=1` (exactly), and `custody:check` reports anything under 14 days. `FEE_BPS` defaults to 20. `MAX_PAYOUT` is whole tokens and must not exceed the hot ceiling.
- **The `sepolia` network** exists only when `SEPOLIA_RPC_URL` is set, so the URL (which often carries an API key) never sits in the repository. This script signs with `DEPLOYER_KEY_FILE`; other `--network sepolia` uses take the key from `SEPOLIA_DEPLOYER_KEY` in the environment, never from a file in the repository.
- **What it does.** It refuses bad inputs before sending anything: zero, duplicate or overlapping addresses, fewer than two guardians, a guardian that is the co-signer, cold key, admin (in any letter case), operator or deployer, a vault delay that is not a positive whole number of seconds or is below 24 h without a test chain and the opt-in, or a guardian-removal delay under three vault delays, above 365 days, overridden off a test chain, or under 14 days without `RAILS_ALLOW_SHORT_DELAYS=1`. Then it:
  1. deploys the registry, factory, payout and escrow;
  2. gives the factory `FACTORY_ROLE` on the registry;
  3. bootstraps the payout as the hot destination;
  4. **protects the co-signer and cold key**;
  5. grants the operator CREATOR, SWEEPER and PAYER, and grants each guardian GUARDIAN plus PAUSER on the escrow and payout;
  6. grants the Safe admin on all four contracts and checks that it holds it;
  7. sets the escrow's registry and the payout's guard (both the registry), last, with every escrow and payout grant made: from then on every escrow role change, and a payout role grant, a pauser or admin revocation, or a cap raise, waits one registry delay (§3, §4.5);
  8. renounces every role the deployer holds.
- **Output.** It writes `custody-11155111.json`. File a copy; a re-run overwrites it.
- **If it fails partway:** the deployer may still be admin of a partial set. Abandon that set and deploy again. An error can print the RPC URL, so do not paste it anywhere public.
- **Verify the contracts on Etherscan** (`ETHERSCAN_API_KEY=<key> SEPOLIA_RPC_URL=<url> npx hardhat verify --network sepolia <address> <constructor args>`), so guardians have Write tabs. The constructor arguments:
  - `VaultRegistry(delay, guardianRemovalDelay, deployer)`
  - `VaultFactory(token, registry, delay, cosigner, cold, deployer)`
  - `RedemptionPayout(token, feeVault, feeBps, maxPayout, deployer)`
  - `DepositEscrow(token, payout, feeVault, feeBps, deployer)`
- **Note the registry's deploy block** for `SEPOLIA_START_BLOCK`, on the co-signer and on every guardian's watcher: it must be at or before that block (§2.4). The deal-engine's `RAILS_SEPOLIA_START_BLOCK` takes the same block (§5.6).

### 5.4 Stellar testnet: deploy the registry

On `usecert-vps`, in the new checkout's `services/deal-engine` (§5.1 item 5), with the Stellar rail configured in `.env`:

```bash
CUSTODY_ADMIN=G<Stellar admin multisig> COSIGNER=G<co-signer, §2.2> COLD=G<cold key> \
GUARDIANS=G<g1>,G<g2> \
corepack pnpm --filter @settlx/deal-engine custody:stellar:deploy
```

- **`CUSTODY_ADMIN` here is the Stellar G account, on the command line.** The `.env` value with the same name is the Sepolia Safe, used by `custody:check`. Variables set on the command line win over `.env`, because `dotenv` does not override them. Never put the G account into `.env`.
- **Defaults.** `WASM_DIR` defaults to `<SettlX>/contracts/target/wasm32v1-none/release`. The delay comes from `vaultDelaySecs`: 86400 unless `RAILS_VAULT_DELAY_SECS` says otherwise. Make sure the legacy `RAILS_VAULT_DELAY_SECS=300` is gone, or the script refuses it. The guardian-removal delay comes from `guardianRemovalDelaySecs`: 14 days unless `GUARDIAN_REMOVAL_DELAY_SECS` says otherwise, which is accepted on a test network only, below 14 days only with `RAILS_ALLOW_SHORT_DELAYS=1`, and never above 365 days; leave it unset for the live registry.
- **Roles.** The sponsor key pays and becomes the creator. The treasury account is the hot destination.
- **What it does.** It uploads both wasm files and deploys the registry with constructor `(admin, delay, guardian_removal_delay, vault_wasm, token, cosigner, cold, hot)`. It then reads back `admin`, `delay`, `guardian_removal_delay`, `is_protected` for both stamped keys and `is_destination(hot)`, writes `custody-stellar.json` and prints `RAILS_STELLAR_REGISTRY=C…`.
- **If it reports "not confirmed":** look the transaction up in the sponsor's history before running again. A re-run deploys a *second* registry, which must then never be used.
- The read-back cannot tell if the co-signer and cold key were swapped. In Lab, read `keys()` on the registry: it must return `(co-signer, cold)` in that order.

The script prints the admin calls, but not the registry they go to. Check the registry id against `custody-stellar.json` and the deploy transaction yourself, then:
- the admin multisig signs `add_creator(<sponsor G>)` and `add_guardian(<G>)` for each guardian, in Stellar Lab;
- the multisig account is the transaction's source, and two signers sign the envelope.

Until then the registry has no creator and no guardians, and `custody:check` fails.

Finally:
- Check that the SAC's `decimals()` is 7, which the co-signer assumes.
- Note the deploy ledger for `STELLAR_START_LEDGER`.

### 5.5 Configure and start the co-signer

1. Fill `/etc/settlx-cosigner/env` from `services/cosigner/.env.example`:
   - the addresses from `custody-11155111.json` and `custody-stellar.json`;
   - `SEPOLIA_PAYOUT` = the v2 payout, `SEPOLIA_ESCROW` = the v2 escrow, `STELLAR_HOT` = the treasury account;
   - `PAYOUT_ALERT_ABOVE`, in whole tokens, below the net leg of a max payout: `maxPayout` less its fee (§2.6, §8 Sepolia payout and escrow);
   - `HEARTBEAT_URL`, from the dead-man check set up in §2.7;
   - the cold key on each chain;
   - the start block and ledger: `SEPOLIA_START_BLOCK` at or before the registry's deploy block (§2.4). Start promptly: the public Soroban RPC keeps about 7 days of events;
   - `MONITOR_MAX_HEAD_AGE_SECS` only to change its default of 600 s;
   - `SEPOLIA_RPC` and `STELLAR_RPC`: this host's own single nodes (§2.1).
2. `sudo systemctl enable --now settlx-cosigner`, then the checks in §2.6.
3. With the start block at the deploy, expect a burst of URGENT pages: `RoleGranted`, `KeyProtected`, `Announced`, the payout's and escrow's `RoleGranted`, `MaxPayoutSet`, `GuardSet`, `RegistrySet` and so on, one per deployment step. Check each against the deployment.
4. Each guardian sets up their own watcher (§4.7) with the same addresses.

### 5.6 Point the deal-engine at v2

On `usecert-vps`, edit `services/deal-engine/.env`. Back it up first, and shred the backup in §6.

- **Set:**
  - `RAILS_SEPOLIA_REGISTRY`, `RAILS_SEPOLIA_FACTORY`, `RAILS_SEPOLIA_ESCROW` and `RAILS_SEPOLIA_PAYOUT` to the v2 addresses;
  - `RAILS_STELLAR_REGISTRY`, `RAILS_STELLAR_SOROBAN_RPC`;
  - `RAILS_COSIGNER_URL=http://<cosigner tailscale name>:<port>` (origin only, no path);
  - `RAILS_COSIGNER_HMAC_KEY` (through the secrets provider in use: env, or a `SECRET_DIR` file);
  - `RAILS_SEPOLIA_COSIGNER`, `RAILS_SEPOLIA_COLD`, `RAILS_STELLAR_COSIGNER` and `RAILS_STELLAR_COLD`: the stamped pair, the co-signer's addresses from `GET /v1/keys` (§2.6) and the cold-key holder's (§1). The deal-engine refuses to start a rail with vaults without them, opens no vault while the factory or registry stamps another pair, and puts money only into vaults stamped with this one. `custody:check` needs them too;
  - `RAILS_SEPOLIA_HOT_CEILING` (= the co-signer's `SEPOLIA_HOT_CEILING`);
  - `RAILS_SEPOLIA_START_BLOCK` to the v2 registry's deploy block (§5.3), which comes before the escrow's. The new build has no cursor yet for the v2 escrow (`rail_cursors` row `ethereum-sepolia:<v2 escrow>`). So it reads the escrow's deposits from this block, and looks a deposit up by its reference from the head back down to it. Left at the legacy value, weeks older, it reads blocks from before v2 existed. A public RPC refuses that old range (`pruned history unavailable`), and every Sepolia pass then fails (`rails pass failed: ethereum-sepolia`). The scanner saves its cursor as it goes, so correcting the value after a start is not enough (§9.20);
  - `CUSTODY_ADMIN` (the Safe), `CUSTODY_GUARDIANS`, `CUSTODY_STELLAR_ADMIN` and `CUSTODY_STELLAR_GUARDIANS`;
  - `CUSTODY_FORBIDDEN_ADDRESSES`: the old deployer, the old governance address and the v2 deployer. If the operator is still the old deployer (rehearsal or devnet only, §5.1 item 8), leave that address out, or `custody:check` reports the operator's three v2 roles as findings;
  - `RAILS_SEPOLIA_KEY`: the fresh operator key, if §5.1 item 8 gave v2 one;
- **Move the old values to:**
  - `RAILS_SEPOLIA_LEGACY_REGISTRY`, `RAILS_SEPOLIA_LEGACY_PAYOUT`, `RAILS_SEPOLIA_LEGACY_TREASURY`, `RAILS_SEPOLIA_LEGACY_ESCROW`, `RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS`, and `RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS` (the payout generation before `RAILS_SEPOLIA_LEGACY_PAYOUT`, the audit's `0xd016…`);
  - both `_PREVIOUS` variables are optional, but each unset one leaves that generation live: the run then prints a WARNING that it stays unpaused and administered by the key that deployed it (which can still unpause the escrow, sweep what lands in it and grant any role; or drain the payout's float or pay it out to any address). Set both, or confirm there is no earlier generation;
  - `DEPLOYER_KEY_FILE`, the file of the **old** deployer key (EXECUTOR on the legacy Treasury). The migration drains each legacy payout with whichever of its keys (governance, old deployer, operator) holds that payout's `DEFAULT_ADMIN_ROLE`: for the previous payout that is normally the old deployer, so this is its key;
  - keep `RAILS_SEPOLIA_GOVERNANCE_KEY` for now.
- **Remove** `RAILS_VAULT_DELAY_SECS=300`.

**Deposits to the legacy escrow.** No deal-engine watches the legacy escrow during the migration:
- the deal-engine is stopped for the whole migration;
- the new build watches only `RAILS_SEPOLIA_ESCROW`, the v2 escrow;
- the migration pauses the legacy escrows at the start of **phase 3**, before draining.

So, before stopping the old build:
  1. Let its watcher catch up. Its `rail_cursors` row `ethereum-sepolia:<legacy escrow>` must be at the head minus confirmations.
  2. After phase 3, list the legacy escrow's deposit events between that block and the pause transaction on Etherscan.
  3. Credit or refund any of them by hand. They were swept into the sink vault without a credit.

### 5.7 Migrate

```bash
cd services/deal-engine
corepack pnpm --filter @settlx/deal-engine build
# stop the deal-engine: pm2 stop settlx-deal-engine (ecosystem.config.js), or its systemd unit
corepack pnpm --filter @settlx/deal-engine custody:migrate     # repeat until it prints `done`
```

Do not start the new build before the migration. Without the v2 variables its reserve drivers vanish. Never run two `custody:migrate` at once: there is no lock.

Each run does every phase that is due and stops when one has to wait. It prints what it waits for, for example "the old registry lists the v2 vaults from <time>; run again after that". Progress is in `services/deal-engine/migrate-custody-v2.state.json`, which holds no secret.

| Phase | What happens | Typical wait |
|---|---|---|
| 1 | Opens one v2 vault per legacy vault. The first Sepolia one is the "sink" for the Treasury, payout float and escrows. | — |
| 2 | Lists the v2 Sepolia vaults on the old registry (governance key) and delists the legacy vaults and payout. | the old registry's delay |
| 3 | Pauses the legacy escrows and payouts (the previous generations too, when their `_PREVIOUS` variable is set). Sweeps and drains them, and proposes and executes each old vault's balance. Treasury → sink after 24 h. Each old Stellar vault pays its exact stroop balance. | old vault delay; Treasury 24 h |
| 4 | Marks the old vaults RETIRED and cancels the old runner's open moves. | — |
| 5 | Pauses the Treasury and renounces every role the governance, deployer **and operator** keys hold on the legacy contracts (the Treasury, the old registry, the legacy escrow and payout, and each previous generation set; admin last), reading each back. | — |
| 6 | Deletes each legacy vault's key rows, only once it reads 0 on the chain. | — |

Gas: the governance key pays for the old vault, registry and payout calls; the deployer for the Treasury; the operator for new vaults; the Stellar sponsor for the fee bumps. Fund all four.

Stops that need a hand (each names its phase; run again after fixing):
- "pause it by hand": none of our keys holds `PAUSER_ROLE` on a legacy contract.
- "sweep it by hand into a v2 vault": an escrow whose `registry()` is not the old registry, or cannot be read (pre-`ab22957` escrows).
- "drain it by hand into a v2 vault with its admin key": a legacy payout with a float whose `guard()` is set to something other than the old registry (it drains only to wallets listed there), or whose guard cannot be read. A payout with no guard, or with no `guard()` getter at all (an older generation), is drained as usual. Its admin key moves the float into a v2 vault by hand (`drain` reaches only what its guard lists, so check which of the platform's wallets that is first), then run again. It needs the key that holds the payout's `DEFAULT_ADMIN_ROLE`.
- "unpause it by hand (PAUSER_ROLE)": the Treasury is paused, and its `execute` needs it unpaused.
- **Phase 6 recovery.** The message "legacy vault X still holds N; its keys are kept. Run phase 3 again by setting "phase": 3 in the state file":
  1. Copy the state file aside.
  2. Change `"phase": 6` to `"phase": 3`.
  3. Run `custody:migrate` again. Phase 3 drains the vault; phases 4 and 5 find their work done; phase 6 deletes the keys.
  - This works for old vaults. It does not help with money that reaches a legacy Treasury, escrow or payout after phase 5, because their admins are renounced.
- A legacy vault bound to a different registry fails with a raw revert. Investigate by hand.
- An old-registry entry the database does not know stays listed. After phase 5 the old registry is frozen. Never send anything to a legacy address again.

When it prints `done`, it lists what to remove from `.env`. Carry on with §6.

---

## 6. Cleanup and acceptance

> **NOT PERFORMED. To be executed by the SettlX team after review.**

### 6.1 Before removing the legacy variables

Run `corepack pnpm --filter @settlx/deal-engine custody:check` once while `RAILS_SEPOLIA_LEGACY_*` is still set. It checks that the legacy Treasury is empty, that the legacy escrow and payout and the previous escrow and payout are paused (R-08), and that no forbidden address holds any role on them. A `_PREVIOUS` variable that is unset prints "not checked" for that generation. Fix any finding first.

### 6.2 Cleanup checklist

- [ ] Remove from `services/deal-engine/.env`:
  - `RAILS_SEPOLIA_GOVERNANCE_KEY`;
  - `DEPLOYER_KEY_FILE`;
  - every `RAILS_SEPOLIA_LEGACY_*`.

  With `SECRET_PROVIDER=file`, also `shred -u "$SECRET_DIR/RAILS_SEPOLIA_GOVERNANCE_KEY"`. `custody:check` sees only its own process environment.
- [ ] `shred -u /home/apps/securex-bridge/sepolia-deployer.key` (the old deployer).
- [ ] `shred -u` the v2 deployer key file.
- [ ] `shred -u` every `.env.bak-*`: under `services/deal-engine`, and also under `/home/apps/settlx` and `/home/apps/securex-bridge`, where the audit (R-09) found them: `find /home/apps/settlx /home/apps/securex-bridge -name '.env.bak-*'`.
- [ ] `shred -u` the `CREDENTIALS.txt` and `.pgpw` files the audit (R-09) found in the `apps` home directory: `find /home/apps -maxdepth 3 \( -name CREDENTIALS.txt -o -name .pgpw \)`. First move anything still needed into the secrets provider in use, and check that no running service reads them.
- [ ] Keep, outside the repo:
  - `migrate-custody-v2.state.json`, `custody-11155111.json` and `custody-stellar.json` (the deployment record);
  - the rehearsal record.

  These files are git-ignored.
- [ ] Start the deal-engine. Watch the first reserve pass in its log: no `reserves pass failed`.
- [ ] The co-signer pages `… proposed to move …` at low priority for the first refill or park. There must be no `Co-signed by us: NO`.
- [ ] The old Stellar vault accounts are emptied but not merged: their sponsor reserves stay locked (testnet). Their keys are deleted, so they cannot be merged later.

### 6.3 Acceptance

Run on the server, with no `CUSTODY_MIN_DELAY_SECS` and no `CUSTODY_SKIP_NETWORKS`:

```bash
corepack pnpm --filter @settlx/deal-engine custody:check
```

- **Expected:** exit 0, no findings, on both rails. The last line reads `custody check: PASS`, with no REHEARSAL marker.
- **Exit codes:** 1 means a finding, or a network that is not configured. 2 means a read failed.
- **Timing:** the check needs at least **two senior** guardians per chain, so run it at least one full delay (24 h) after the last guardian grant or `add_guardian`.

Then re-run the audit's read-only checks (section 8):

- [ ] Every ACTIVE vault's `owner1` is the co-signer and `owner2` the cold key: the pair the factory or registry stamps, and also the deal-engine's own `RAILS_<NET>_COSIGNER` / `RAILS_<NET>_COLD`. `custody:check` compares both: a factory or registry stamping a pair other than the configured one is a finding (`… stamps (…), not SettlX's pair …`), and so is every live vault carrying one, a QUARANTINED one included (`vault … carries stamped keys that are not SettlX's`).
- [ ] `rail_vault_keys` has exactly one row per non-retired vault, and none for retired ones.
- [ ] The registry `delay()` is 86400 on both chains.
- [ ] The registry `guardianRemovalDelay()` / `guardian_removal_delay()` is 1209600 (14 days) on both chains.
- [ ] No `DEFAULT_ADMIN_ROLE` anywhere but the Safe. The Stellar registry `admin()` is the multisig.
- [ ] The Sepolia admin (`CUSTODY_ADMIN`) really is a Safe. It has code, and is neither an EOA nor an EIP-7702 delegated EOA. Its code must be, byte for byte, the proxy a canonical Safe proxy factory deploys:
  - **The proxy.** For each factory in `CUSTODY_SAFE_PROXY_FACTORIES` (comma-separated; by default SafeProxyFactory 1.4.1 `0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67`, GnosisSafeProxyFactory 1.3.0 `0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2` and its eip155 deployment `0xC22834581EbC8527d974F8a1c97E1bEA4EF910BC`) that has code on the chain, the check runs the factory's `proxyCreationCode()` with the admin's singleton appended as a contract creation (`eth_call`, nothing sent), and compares the runtime it returns with the admin's code. One must match. A contract that only answers the Safe's views, or a proxy with one extra path for one key, matches none and is a finding.
  - **The singleton.** Storage slot 0 (the singleton the proxy runs) is a known Safe singleton, from `CUSTODY_SAFE_SINGLETONS` (by default Safe and SafeL2 1.4.1, and 1.3.0 in both its deployments), and has code.
  - **No guard** (slot `keccak256("guard_manager.guard.address")` is zero), and a fallback handler that is unset or in `CUSTODY_SAFE_FALLBACK_HANDLERS` (by default the 1.4.1 and both 1.3.0 compatibility handlers).
  - A Safe deployed by any other factory or version (1.0, 1.1.1, 1.5, a custom factory), or with a guard or a custom fallback handler, is now a finding. Name its factory, singleton or handler in the variable only after checking that deployment by hand.
  - Then `getThreshold()` is at least `CUSTODY_MIN_SAFE_THRESHOLD` (default 2; never set it below 2). `getOwners()` lists at least threshold + 1 owners. `getModulesPaginated` lists no module: an enabled module executes without the owners' signatures. A contract that reverts on those calls is reported as "not a Safe multisig". As a second check, confirm in the Safe UI that **Settings → Modules** is empty.
- [ ] The Stellar registry's `admin()` is a classic account, not a contract (Horizon, `/accounts/<G>`). Its only signers are ed25519 keys (G…): a hash-x, pre-authorized transaction or signed-payload signer is a finding. Its medium threshold is above 0. No single signer, the master key included, reaches the medium threshold alone, and the key signers together do, even without the heaviest of them (one lost key must not lock the admin: three weight-1 signers at 2-of-3). It has at least two key signers of weight above 0. Its high threshold is not below its medium threshold, or fewer signers could change the signer set than can act as admin.
- [ ] No Safe owner and no Stellar admin signer (nor the key a signed-payload signer embeds) is a platform key: the operator, the Stellar sponsor, hot wallet or fee account, the co-signer, the cold key, a vault's server key (any owner 0 or `rail_vault_keys` row), or on Sepolia a `CUSTODY_FORBIDDEN_ADDRESSES` entry.
- [ ] At least two `GUARDIAN_ROLE` holders per chain, two of them senior.
- [ ] The co-signer and the cold key are `protectedKey` / `is_protected` on both registries.
- [ ] The old Treasury holds 0. The v2 deployer holds no role on any contract, and the old deployer none on a legacy contract. The operator is not the old deployer (§5.1 item 8) and holds exactly `CREATOR_ROLE` on the factory, `SWEEPER_ROLE` on the escrow and `PAYER_ROLE` on the payout.
- [ ] The Stellar vault account `GBXDAD…YCCD` holds 0, and a registry-built vault contract holds the Stellar reserve.

What `custody:check` does not check:
- who else holds a role: neither chain lists role holders, so unknown holders are the monitor's job;
- that each stored owner-0 secret derives to its recorded address;
- any Stellar forbidden-address list;
- who the Safe owners and Stellar admin signers are, beyond the platform keys: compare them with §1 by hand. In particular, **an owner that is itself a contract** (a nested 1-of-1 Safe, or any single-key contract) counts as one owner: the check does not look through it, so a Safe of three owners one of which is a one-key contract is not what §1 asks for. Check each owner's code on Etherscan; every owner should be an EOA on a hardware wallet;
- the Safe singleton's code hash: a listed singleton address is taken to be the canonical deployment, its code only checked to exist. On a chain where those addresses hold something else, a Safe would pass;
- pending payout or escrow role changes and payout cap raises (`roleChangeAt`, `maxPayoutAt`), rescue vetoes and pending guardian votes: the monitor pages each one when it happens (§8).

---

## 7. Drill, quarterly

On testnet, on a **drill deployment**, never on the live vaults. A declaration is permanent, so the drill always declares an address that exists for that purpose only: **the quarter's throwaway destination**.

Set it up once and keep it:
- a v2 set deployed from the reviewed commits (§5) with a short delay (`RAILS_ALLOW_SHORT_DELAYS=1` on both deploys, with `VAULT_DELAY_SECS=600` on Sepolia and `RAILS_VAULT_DELAY_SECS=600` on Stellar), whose admin is a drill admin (a test Safe and a test Stellar multisig, or keys the drill lead holds);
- the **real** guardians' and cold-key holder's hardware wallets, so the drill exercises them;
- a throwaway co-signer key and a drill co-signer instance paging a drill channel;
- two drill vaults whose owner 0 is a drill wallet. The drill lead holds `CREATOR_ROLE` on the drill factory, or is the creator on Stellar.

**At least one drill delay before each drill** (10 minutes; a day ahead is easier):
1. Make a fresh address for the quarter's throwaway destination, one per chain: a new EOA and a new funded G account. It is declared during the drill, and a declared address can never be listed again, so every quarter needs a new one.
2. The drill admin announces it as a hot/payout destination: `announce(<the quarter's throwaway destination>, 2)` on the drill registry (Safe on Sepolia, admin account on Stellar). It becomes a destination one drill delay later, and the drill monitor pages `Announced … kind=2` / `announced`.

Each quarter:
1. **Propose a refill to the quarter's throwaway destination.** From a drill vault, owner 0 and the cold key sign it with `custody:sign` (§4.8): `build --kind transfer`, the drill owner 0 signs with `sign --key-file`, the cold key on its hardware wallet, then `combine`, and anyone submits `propose`. On Stellar: `--a <drill owner0> --b <cold> --to <the quarter's throwaway destination>`. The co-signer is deliberately left out.
2. **The alert fires.** The drill monitor pages `… proposed to move … to <the quarter's throwaway destination> … Co-signed by us: NO` as URGENT. Note how long the page took.
3. **Two guardians declare the quarter's throwaway destination** (§4.2): one votes, the drill monitor pages `CompromiseVoted` / `cmp_vote`, and a second guardian votes within the drill delay (10 minutes: a vote expires after one delay). Time how long reaching the second guardian took. After the drill delay, confirm that `execute(id)` reverts (`NotADestination` / "not a destination").
4. **The cold key cancels a second proposal** (§4.2), from the first drill vault to the second. Confirm `spent(id)`, and that `execute` reverts with `NotProposed` / "not proposed".
5. Rehearse an owner rescue and, every other quarter, an admin rescue on Stellar (§4.3), into the second drill vault, with `custody:sign`. Once a year, also rehearse the Stellar co-signer and cold key move of §4.2 against the drill co-signer: its ten-minute window is the part to practise.
6. **The dead-man check fires.** Stop the drill co-signer (`systemctl stop`). Its heartbeat check (§2.7) must alert every guardian within period plus grace (15 minutes). Start it again and confirm the check turns green.
7. On the **live** deployment:
   - read every guardian's `isSeniorGuardian` / `is_senior_guardian`;
   - run the Soroban TTL procedure in §4.6: extend every listed entry with `stellar contract extend`, then check a sample;
   - check that the latest off-host audit copy is a prefix of the live log, and that its last hash matches the line it ends on (§2.5);
   - check that `custody:check` exits 0. During a planned co-signer replacement (§4.9, steps 3 to 5) it reports `owner 1 is not the co-signer` (and `owner 2 is not the cold key` if the cold key changes) for every old vault still live: expected, and only those findings. Hold the drill's acceptance until the replacement is done, or record them as such;
   - check that the co-signer's heartbeat check (§2.7) and every guardian's own watcher check (§4.7) are green, and that their alert contacts are current.
8. Write down who took part, the times and anything that failed.

---

## 8. Monitor pages and what to do

The co-signer host posts each page as `{"text": "<URGENT >…"}` to `ALERT_WEBHOOK_URL`, and emails the same text to `ALERT_EMAIL_TO` (§2.8).
- A page that cannot be delivered aborts the poll, and is sent again on the next pass (every 30 s). A duplicate page is possible; a lost one is not.
- Sepolia is read 12 blocks behind the head.
- The monitor's own death is not a page from the host: the dead-man check (§2.7) alerts when its heartbeat stops.
- A guardian's own watcher (§4.7) sends the same pages to that guardian, except as noted for proposals and executions.
- **How a page reads.** Each page opens with the chain (`Sepolia: …`), names every address by its role and always prints it whole (`the escrow 0x…`, `the payout wallet 0x…`, `vault 0x…`, `unknown address 0x…`), shows amounts in tokens with the base units in brackets (`60 USDC (60000000 base units)`), and ends with its ids and `(tx …)`. A routine page says `Routine: no action needed.`; a page that needs a human says `ACTION NEEDED:` followed by what to do, and is URGENT. A watch-only watcher's proposals and executions say `Co-signed by us: not checked (watch-only).` and are low priority. In the email, the subject shortens each long address to `0xBaD2…9894`; the body keeps it whole.
- **Where the pages go.** `ALERT_WEBHOOK_URL` on the co-signer host must point at **the admin team's channel**, and on each guardian's watch-only watcher at **that guardian's own**. Every proposal, rescue, co-signature, cancellation, execution and receipt on a vault the factory or registry built is paged there, the routine ones at low priority: a channel nobody reads is a silent vault.

**Treat every URGENT page you cannot tie to a planned, announced change as an attack until shown otherwise.**

### Sepolia registry and factory (all URGENT except where noted)

| Page | Meaning | What to do |
|---|---|---|
| `Sepolia registry Announced(who=…, kind=1, activeAt=…)` | A vault listed (kind 1), normally by the factory. | Routine if a `VaultCreated` for the same address arrives with it, for a vault the deal-engine created. Otherwise a `FACTORY_ROLE` holder other than the factory listed it, or a stolen creator key built it: one guardian **vetoes it as a rescue target at once** (§4.2), and two guardians declare it before `activeAt`. |
| `Announced(… kind=2 …)` | The Safe listed a new hot/payout destination. It goes live at `activeAt`. | Must match an announced multisig change. If not, two guardians declare `who` before `activeAt` (§4.2): an address the Safe announces as a payout wallet is one it can `drain` the payout float to once live. |
| `Removed(who=…)` | Delisted, by a retirement or by the Safe. | Routine with a `VaultRetired`. Otherwise ask the multisig, and if `who` is a live engine vault, **one guardian pauses the escrow at once**: with its vaults delisted the engine cannot sweep, so deposits pool in the escrow for a sweeper the multisig may have scheduled (§0, §4.2). |
| `CompromiseVoted(who=…, by=…)` | One guardian's vote to declare `who`. Alone it changes nothing; it expires one registry delay after it was cast. | Ask `by` why, at once. If the reason holds, a second guardian votes within the delay (§4.2). Never second a vote you cannot tie to a reason. An unexplained vote is a guardian key acting alone: investigate `by`. |
| `Compromised(who=…, by=…)` | The declaration of `who` took effect: `by` is the multisig, or the guardian whose vote completed another's (see the `CompromiseVoted` before it). | Confirm with both guardians, or the Safe's signers, and record why. If `who` is a stamped key, follow §4.4. If it is owner 0, follow §4.2. If it is the payout, replace it (§4.2). If it is a guardian, that guardian lost seniority, so investigate both voters. |
| `RescueTargetVetoed(who=…, by=…)` | `by` (a guardian, or the Safe) vetoed vault `who` as a rescue target, for good. | Expected only for a vault nobody planned, or during an incident. Confirm with `by`. A veto on a vault a planned rescue needs means the rescue goes to another vault (§4.3). One guardian vetoing many vaults unprompted is a rogue guardian (§0): the Safe schedules its removal. |
| `KeyProtected(who=…)` | A key was stamped. | Expected only at deployment and with `KeysChanged`. Anything else: why is the multisig protecting this address? |
| `GuardianRemovalScheduled(who=…, at=…)` | The Safe started removing a guardian. Final at `at`, the guardian-removal delay (14 days) later. | Must be a planned change. If not, it is the prelude to acting without that guardian: alert every guardian. It cannot be cancelled (§4.5). Until `at` that guardian still holds the role: every guardian watches for a `RoleGranted(GUARDIAN_ROLE)`, a `FACTORY_ROLE` grant, a `KeysChanged` and every `Announced(kind=1)`, and **vetoes each vault nobody planned at its announcement**, not only when a rescue appears: the Safe can propose a rescue minutes before `at`, and a veto outlives the guardian. After `at` a compromised multisig is no longer contained. |
| `GuardianRemovalLapsed(who=…)` | A scheduled removal was not carried out within 7 days of falling due, and was cleared (by anyone, or by a fresh schedule, which then pages `GuardianRemovalScheduled`). | Expected only when a planned removal was dropped. The guardian keeps the role. |
| `RoleGranted(role=GUARDIAN_ROLE, account=…)` | A new guardian. | Must be planned. An unplanned one is a possible sleeper; it becomes senior after a full delay. Treat every vault announced from now on as a possible rescue target and veto those nobody planned. |
| `RoleGranted`/`RoleRevoked`/`RoleAdminChanged` (any other role, registry or factory) | Admin or factory role change. | Must match a planned Safe transaction. `DEFAULT_ADMIN_ROLE` to anyone but the Safe, or `FACTORY_ROLE`/`CREATOR_ROLE` to an unknown address, is an incident: the multisig revokes it, and guardians veto every vault listed meanwhile and declare any address listed as a vault that the factory did not build (a `FACTORY_ROLE` holder can list any address). |
| `Sepolia factory KeysChanged(cosigner=…, cold=…) -- If this key change was not planned …` | New stamped pair for every vault built from now on. The multisig sets it at once. | Must be a planned change. After a stamped-key incident (§4.4), apply the co-signer's and the deal-engine's env change and restart both (§4.4 step 4): until then the co-signer refuses moves into new vaults and pages a key mismatch at its next start, and the engine opens none. In a planned replacement (§4.9) the co-signer keeps its keys until the old vaults are drained, and signs only ROTATIONs into the new vaults meanwhile. **Not planned:** two keys the multisig holds would be two of three owners of every new vault. 1. Stop the deal-engine (`pm2 stop settlx-deal-engine`, or its unit), at once, whatever its log says: it should already refuse (`the factory stamps keys that are not SettlX's`), but with the host or its `.env` also in the attacker's hands it would not. A guardian also pauses the escrow: nothing sweeps it while the engine is stopped, so if an escrow `RoleChangeScheduled` is also pending, the escrow's balance rests only on two guardians declaring every address listed since. 2. Two guardians declare every vault built since (`VaultCreated` after this page, and any `Announced(kind=1)`) and every address announced since (`Announced(kind=2)`), each before it can receive money or be sent to: a declared vault is delisted, so nothing is swept or parked into it, and a declared destination can receive nothing (§4.2). One guardian also vetoes each such vault (§4.2). The new keys are protected: only the multisig could declare them, and guardians cannot. 3. Run `custody:check`: it reports the factory's pair and every vault carrying it. 4. Start the deal-engine again only once the multisig has set SettlX's pair back, or after a review of every vault it lists. |
| `VaultCreated(…)` / `VaultRetired(…)` (low priority) | Routine rotation. | Check that `owner0` and the vault appear in the deal-engine's reserves panel. A vault the deal-engine did not create, or a retirement it did not make, means the creator key was stolen. A stolen creator key can mint `[attacker, co-signer, cold]` vaults that list after 24 h, and retire empty vaults. The Safe revokes `CREATOR_ROLE` from the operator; one guardian vetoes the rogue vault at once, and two guardians declare it. |
| `… emitted an unrecognised event (topic <topic>): this monitor cannot read it. ACTION NEEDED: …` | An event the monitor does not know. | Look the transaction up on Etherscan. |

### Sepolia vaults (only vaults the factory built)

| Page | Meaning | What to do |
|---|---|---|
| `Sepolia: vault … proposed to move <amount> to <role and address>. It runs at <time> UTC unless it is cancelled before then. Co-signed by us: yes. Routine: no action needed. (proposal id …, tx …)` (low priority) | A move the co-signer signed. | Glance at it. It runs a day later. |
| `… Co-signed by us: NO. ACTION NEEDED: two other owners proposed this move without the co-signer …` (URGENT) | Two other owners (owner 0 and the cold key) proposed a move. That should never happen unattended. | Unless it is an announced manual move: the cold key cancels it, and two guardians declare `<to>` before the run time if it is not a platform wallet (§4.2). Then find which of owner 0 and the cold key leaked. |
| `… RescueProposed(id=…, signer=…)` | An owner rescue, or an admin rescue (`signer` = the Safe). | Must be announced (§4.3). If not, one guardian vetoes the target (§4.2). |
| `… AdminRescueCosigned(id=…, guardian=…)` | A senior guardian co-signed an admin rescue. | Ask that guardian at once. If they did not sign it, their key leaked: veto the target at once, then two guardians (or the Safe) declare the guardian, which strips its seniority, and the Safe schedules its removal. |
| `… Co-signed by us: not checked (watch-only). Compare with the co-signer's own page for the same proposal id …` (low priority, a guardian's watcher only; on proposals and on executions) | The watcher cannot tell who signed a proposal or an execution (§4.7). | Compare with the co-signer's pages for the same `proposal id`. If the co-signer's heartbeat check is down, look up the `propose` transaction (for an execution, the execution's transaction and the `propose` before it) and treat an unannounced move as `Co-signed by us: NO`. |
| `Sepolia: a pending transfer was cancelled in vault …. ACTION NEEDED: a cancel nobody planned means a stolen stamped key … (proposal id …, tx …)` | One owner cancelled a pending transfer. | Tie it to the deal-engine's log (`move <id> cancelled on the chain: <cause>`, §9.14) or to a cold-key cancel someone announced (§4.2). If neither: a stamped key (the co-signer or the cold key) is stolen and can cancel every pending transfer on every vault. The multisig declares it (§4.4); the engine records such a cancel as EXECUTED `already-done:<id>` (§9.14), so the page is where it shows. |
| `Sepolia: vault … moved <amount> to <role and address>. Co-signed by us: yes. Routine: no action needed. (proposal id …, tx …)` (low priority) | A transfer out of the vault completed, and the co-signer signed that proposal. | Routine. Match it to the proposal page of the same `proposal id`. |
| `Sepolia: vault … moved <amount> to <role and address>. Co-signed by us: NO. ACTION NEEDED: an execution the co-signer did not sign … (proposal id …, tx …)` (URGENT) | A transfer ran that the co-signer never signed: two other owners moved it (the cold key and owner 0), or a stolen key. | Tie it to an announced manual move (§4.2, §4.8). If nobody planned it, follow §4.4 at once: the funds already left, so declare `<to>` if it is not a platform wallet and find which of owner 0 and the cold key leaked. |
| `Sepolia: vault … received <amount> from the escrow, the payout wallet or vault <from>. Routine: no action needed. (tx …)` (low priority) | The reserve token arrived from the deposit escrow's sweep, the payout's park, or a vault-to-vault transfer. | Routine. |
| `Sepolia: vault … received <amount> from unknown address <from>, which is not the escrow, the payout wallet or a watched vault. ACTION NEEDED: a stranger funding a vault is not expected … (tx …)` (URGENT) | Anyone else sent the reserve token straight to the vault. | Investigate the sender: is it a platform wallet, a partner or a mistake? Funds sent to a vault are not lost but are not on the books either. If the sender is unknown, look at what it did elsewhere (dusting, a test by an insider) and tell the guardians. After 5 such pages in one pass the monitor stops paging them one by one and sends a single URGENT summary (`<n> more transfers from unknown senders into watched vaults this pass …, totalling <amount>. ACTION NEEDED: …`), so a flood of dust cannot bury other URGENT pages: read the chain for the rest. |

### Sepolia payout and escrow (all URGENT)

The v2 `RedemptionPayout` (`SEPOLIA_PAYOUT`) and `DepositEscrow` (`SEPOLIA_ESCROW`). The guardians hold `PAUSER_ROLE` on both; the operator holds `PAYER_ROLE` on the payout and `SWEEPER_ROLE` on the escrow. The Safe holds no `PAUSER_ROLE` on either (§4.2).

On the payout, with its guard set, the Safe's grants of any role, its revocations of a pauser or an admin, and its cap raises are **scheduled first** and apply one registry delay later (`at`). That delay is the guardians' window: **an unannounced schedule is the cue for two guardians to declare the payout** before `at` (§4.2). A due schedule not applied within 7 days lapses and must be scheduled again. Revoking a payer or a funder, cutting the cap, pausing and draining to listed wallets stay instant.

On the escrow, with its registry set, **every** role change is scheduled the same way, every revocation included, the sweeper's too. That delay is the window in which **one guardian pauses the escrow**, which bounds what a sweeper the Safe scheduled can reach to what arrived before the pause (the deal-engine meanwhile sweeps what it can, unless the Safe delisted its vaults), and **two guardians declare any vault the Safe listed**, which stops it entirely (§4.2). Past the delay a pauser grant scheduled alongside lets the Safe unpause: from then on only the declaration holds.

| Page | Meaning | What to do |
|---|---|---|
| `Sepolia payout RoleChangeScheduled(role=…, account=…, grant=…, at=…)` | The Safe scheduled a role grant (`grant=true`) or a pauser or admin revocation on the payout. It applies at `at` at the earliest. | Must match an announced Safe change. If not, **two guardians declare the payout before `at`** (§4.2): a schedule granting `PAYER_ROLE` or `DEFAULT_ADMIN_ROLE` to an unknown address, or revoking the guardians' `PAUSER_ROLE`, is the start of taking the float. |
| `Sepolia payout RoleChangeCancelled(role=…, account=…, grant=…)` | A scheduled role change was withdrawn. | Informational; the safe direction. Confirm it was the Safe's plan. |
| `Sepolia escrow RoleChangeScheduled(role=…, account=…, grant=…, at=…) -- If this escrow role change was not planned …` | The Safe scheduled a grant (`grant=true`) or a revocation of any escrow role, the sweeper's included. It applies at `at` at the earliest. | Must match an announced Safe change. If not: **one guardian pauses the escrow now** (§4.2), which bounds what the change can reach to what arrived before the pause; **keep the deal-engine running and sweeping** what it can (a `Removed` of its vaults means it cannot: pause at once all the more); and **two guardians declare every vault the Safe listed** (`Announced(kind=1)` with no `VaultCreated` from the deal-engine's factory, after a `FACTORY_ROLE` grant) before its `activeAt`, which stops it entirely. A schedule granting `SWEEPER_ROLE`, `DEFAULT_ADMIN_ROLE` or `PAUSER_ROLE` (it lets the multisig unpause) to an unknown address, or revoking the operator's `SWEEPER_ROLE` or a guardian's `PAUSER_ROLE`, is the start of taking the deposits. |
| `Sepolia escrow RoleChangeCancelled(role=…, account=…, grant=…)` | A scheduled escrow role change was withdrawn. | Informational; the safe direction. Confirm it was the Safe's plan before a guardian unpauses. |
| `Sepolia payout RoleGranted(role=…, account=…)` / `RoleRevoked` / `RoleAdminChanged` | A payer, funder, pauser or admin change on the payout. With the guard set, a grant or a pauser or admin revocation lands only from a due schedule (`applyRoleChange`); a `RoleRevoked` of a payer or a funder can come straight from the Safe; a renounce is always instant. | Must match a `RoleChangeScheduled` paged at least one delay earlier, or a planned revocation. A new `PAYER_ROLE` holder can pay up to `maxPayout` per transaction: a guardian pauses the payout, and the Safe revokes the role at once. `DEFAULT_ADMIN_ROLE` to anyone but the Safe is an incident: that holder can schedule changes and `drain` to listed destinations. |
| `Sepolia payout MaxPayoutScheduled(value=…, at=…)` | The Safe scheduled a raise of the per-payment cap to `value` (token base units), applicable at `at`. If `PAYOUT_ALERT_ABOVE` would no longer catch a max payout at `value`, a second URGENT page says so the same day. | Must match an announced Safe change. If not, two guardians declare the payout before `at` (§4.2). After a planned one, lower `PAYOUT_ALERT_ABOVE` before `at` if the second page came (§9.13). |
| `Sepolia payout MaxPayoutCancelled(value=…)` | A scheduled raise was withdrawn. | Informational; the safe direction. |
| `Sepolia payout MaxPayoutSet(previous=…, current=…)` | The per-payment cap changed: a cut (instant), or a raise applied after its `MaxPayoutScheduled`. | A raise must follow a `MaxPayoutScheduled` paged at least one delay earlier. A cut is the safe direction. After any change, keep `PAYOUT_ALERT_ABOVE` below the new cap's net leg (§9.13). |
| `Sepolia payout Drained(to=…, amount=…)` | The Safe moved float out of the payout with `drain`, to a listed wallet. | Must match an announced drain into a platform vault. A drain to an address you do not know means that address was listed: check its `Announced(kind=2)`, and two guardians declare it if it is not the platform's. |
| `Sepolia payout Paused(account=…)` / `Unpaused(account=…)` | Payouts stopped or resumed. | A pause is the safe direction: find out who and why. An unpause nobody announced, during an incident, is a pauser key acting against the guardians: pause again, and the Safe schedules the revocation of that key's `PAUSER_ROLE` (it applies one delay later). A guardian pausing again and again with no reason is a rogue guardian (§0): another guardian unpauses, and the Safe schedules both its pauser revocation and its guardian removal. |
| `Sepolia payout GuardSet(guard=…)` | The payout was bound to a registry. Set once, at deployment. | `guard` must be the registry. Any other address is a deployment incident. |
| `Sepolia escrow RoleGranted` / `RoleRevoked` / `RoleAdminChanged` | A sweeper, pauser or admin change on the escrow. With the registry set, a grant or a revocation lands only from a due schedule (`applyRoleChange`); a renounce is always instant. | Must match an escrow `RoleChangeScheduled` paged at least one delay earlier, or a renounce. A sweeper can move deposits only into listed vaults, but an unknown one is still an incident: a guardian pauses the escrow, the engine keeps sweeping, and the Safe schedules its revocation. `DEFAULT_ADMIN_ROLE` as for the payout. |
| `Sepolia escrow Paused(account=…)` / `Unpaused(account=…)` | Deposits stopped or resumed. Sweeps are not pausable. | As for the payout. |
| `Sepolia escrow RegistrySet(registry=…)` | The escrow was bound to the vault list. Set once, at deployment. | `registry` must be the registry. |
| `Sepolia: the payout wallet … sent <amount> to <role and address>, above the PAYOUT_ALERT_ABOVE threshold of <threshold>. ACTION NEEDED: …` | A transfer of `SEPOLIA_TOKEN` out of the payout above the threshold (amounts in tokens, base units in brackets): a large redemption (`payout`; its fee leg to the fee vault is a separate transfer), a `park` into a vault, or an admin `drain`. | Tie it to a redemption the deal-engine made, a planned park, or an announced drain; Etherscan shows which function. If you cannot: a guardian pauses the payout, then the Safe revokes the key that moved it. |
| `Sepolia payout emitted an unrecognised event …` / `Sepolia escrow emitted an unrecognised event …` | An event the monitor does not know. | Look the transaction up on Etherscan. |

Transfers at or below `PAYOUT_ALERT_ABOVE` do not page. A stolen payer key that pays out just under it, many times, shows only as the float emptying and as refill proposals (low priority). Keep the threshold well below `maxPayout`; the float itself is bounded by `SEPOLIA_HOT_CEILING`. A threshold at or above the net leg of a max payout is paged URGENT at start, and after any `MaxPayoutScheduled` or `MaxPayoutSet` that causes it: `Sepolia payout: PAYOUT_ALERT_ABOVE does not catch a max payout: lower it.` The co-signer keeps running and signing (§9.13).

**Gross and net.** The watch compares each token transfer, not the redemption. A `payout` of `gross` sends `net` (gross minus the fee) to the customer and the fee to the fee vault, as two transfers. A redemption whose gross is just above the threshold pages only if its net leg is above it too. That is why the threshold must sit below the net leg of a max payout, not below `maxPayout` itself (§2.6).

**No replay for an upgraded co-signer.** A co-signer that already has a cursor (`audit.log.sepolia-cursor`) resumes from it. The payout and escrow watch starts at that block: their earlier history (role grants, `MaxPayoutSet`, pauses, float transfers) is not paged. After upgrading, check the payout's and the escrow's role holders, `maxPayout()` and `paused()` once by hand on Etherscan. To page that history instead:
1. Stop the service.
2. Lower `SEPOLIA_START_BLOCK` in `/etc/settlx-cosigner/env` to the payout's deploy block or earlier. The service ignores a cursor below `SEPOLIA_START_BLOCK - 1` and starts at `SEPOLIA_START_BLOCK` instead.
3. Write the payout's deploy block minus one into `audit.log.sepolia-cursor`.
4. Restart.

Expect the registry and vault pages from that range to repeat. A replayed `MaxPayoutSet` is checked against `PAYOUT_ALERT_ABOVE` as if its `current` were still the cap, so one since superseded can page a spurious URGENT `PAYOUT_ALERT_ABOVE does not catch a max payout`: compare with the payout's `maxPayout()` now before acting on it.

### Stellar: no payout or escrow contract to watch

The Stellar side has no equivalent of these two contracts:
- The hot wallet is the treasury **account** (`STELLAR_HOT`, a classic `G…` account). It has no roles, no payout cap and no pause.
- `contracts/escrow` in SettlX is the per-deal escrow (buyer, seller, milestones), not a reserve or payout path.

So nothing pages for payments out of the treasury account or for changes to its signers and thresholds. Its exposure is bounded by `STELLAR_HOT_CEILING`: the co-signer refuses refills that would take it higher. Check the treasury account's payments and signers on Stellar Expert during each drill (§7) and after any incident.

### Stellar registry (all URGENT, routine ones included)

| Page | Meaning | What to do |
|---|---|---|
| `announced: <who> [kind, activeAt]` | A vault listed by `create_vault`, or a destination by the admin. | Rotation creates vaults monthly, so a kind-1 page for a vault in the reserves panel is routine. Kind 2, or an unknown vault, follows the Sepolia rules above. |
| `removed: <who>` | Retirement or admin removal. | As for Sepolia `Removed`. |
| `cmp_vote: <who> <by>` | One guardian's vote to declare `who`; nothing changes yet, and it expires one delay after it was cast. | As for Sepolia `CompromiseVoted`. |
| `compromis: <who> <by>` | The declaration of `who` took effect: `by` is the admin, or the guardian whose vote completed another's. | As for Sepolia `Compromised`. |
| `veto: <who> <by>` | `by` vetoed vault `who` as a rescue target, for good. | As for Sepolia `RescueTargetVetoed`. |
| `crt_add` / `crt_rm` | Creator added or removed. | Must be planned. An unknown creator can build vaults: the admin calls `remove_creator`. |
| `grd_add` | A new guardian. | As for Sepolia `RoleGranted(GUARDIAN_ROLE)`. A re-add of an existing guardian does not page, and changes nothing but the TTL, and only when under 30 days remain (§4.6). |
| `grd_rm: <who> <due>` | A guardian removal was **scheduled**. | As for `GuardianRemovalScheduled`. |
| `grd_out: <who>` | A scheduled removal became final. | Expected only after a planned `grd_rm`. |
| `grd_lapse: <who>` | A scheduled removal was not finalized within 7 days of its due time and was cleared (by `expire_guardian_removal`, or by a fresh `remove_guardian`, which then pages `grd_rm`). | As for Sepolia `GuardianRemovalLapsed`. |
| `keys: [cosigner, cold] -- If this key change was not planned …` | `set_keys` changed the stamped pair for every vault built from now on. | As for `KeysChanged`, unplanned case included: stop the deal-engine, and two guardians declare every vault built since (`announced` kind 1) and every address announced since (kind 2). On Stellar a park is a plain token transfer that nothing on chain checks, so the deal-engine's own refusal is the only check before one. Stellar has no separate "protected" event: `keys` and the constructor are the protections. |

### Stellar vaults (only vaults the registry built)

| Page | What to do |
|---|---|
| `Stellar: vault … proposed to move <amount> to <role and address>. It runs at … UTC unless it is cancelled before then. Co-signed by us: yes. Routine: no action needed. (proposal id …, tx …)` (low priority) | Routine; the co-signer signed it. |
| `… Co-signed by us: NO. ACTION NEEDED: …` (URGENT) | As for Sepolia. |
| `Stellar: vault …: a rescue was proposed (id …, by <owner or admin>). ACTION NEEDED: …` | As for `RescueProposed`: veto its target if nobody announced it. |
| `Stellar: vault …: a guardian co-signed an admin rescue (id …, by <guardian>). ACTION NEEDED: …` | As for `AdminRescueCosigned`. |
| `Stellar: vault …: a pending transfer was cancelled (id …, by <owner>). ACTION NEEDED: a cancel nobody planned means a stolen stamped key …` | As for Sepolia `Cancelled`. `by` names the owner that cancelled: owner 0 is the deal-engine's, owners 1 and 2 the co-signer and the cold key. |
| `Stellar: vault … moved <amount> to <role and address>. Co-signed by us: yes. Routine: no action needed. (proposal id …, tx …)` (low priority) | A transfer out of the vault completed, and the co-signer signed that proposal. | Routine. |
| `… moved … Co-signed by us: NO. ACTION NEEDED: an execution the co-signer did not sign … (proposal id …, tx …)` (URGENT) | As for Sepolia: two other owners moved it (the cold key and owner 0), or a stolen key. | As for Sepolia: §4.4. |
| `Stellar: vault … received <amount> from the hot wallet or vault <from>. Routine: no action needed. (tx …)` (low priority) | The rail asset arrived from the treasury account (`STELLAR_HOT`) or from another vault. Read from the Stellar Asset Contract's `transfer` events (`STELLAR_ASSET_CONTRACT`) whose recipient is a vault the registry built. | Routine. |
| `Stellar: vault … received <amount> from unknown address <from>, which is not the hot wallet or a registry-built vault. ACTION NEEDED: a stranger funding a vault is not expected … (tx …)` (URGENT) | Anyone else, the cold key included, sent the rail asset straight to the vault. | As for Sepolia: investigate the sender; the same cap of 5 pages per pass, then one summary. |

### The monitor itself

| Page | What to do |
|---|---|
| `Sepolia monitor stalled: poll failed: …` / `behind the head for more than N min` (also Stellar) | The co-signer cannot see the chain. Check the RPC (its own endpoints, §2.1) and the host. Until the matching `monitor recovered` page arrives, nobody is watching: have a guardian watch the contracts on Etherscan or Stellar Expert. `MONITOR_STALL_MINUTES` (default 30) sets the window for "behind the head". A failing poll pages only once polls have failed without a break for `MONITOR_POLL_FAIL_MINUTES` (default 5; the page says for how long), so a passing RPC hiccup pages nothing; each failure is still in the service log (`poll failed: …`) and stops the heartbeat at once. |
| `Sepolia monitor stalled: chain head N is S s old by its own time (limit L s)` / `chain head has stayed at N for S s (limit L s)` / `the RPC gives no time for its head N` (also Stellar, for ledgers) | The RPC answers, but its head is frozen or stale: a node out of sync, a balancer pinned to a stale backend, or a hostile provider. Nothing is read meanwhile, and the heartbeat stops. `MONITOR_MAX_HEAD_AGE_SECS` (default 600) sets the limit. Compare the head with a block explorer. Switch the RPC to this host's backup provider account (a single node, independent of the deal-engine's, §2.1). On Stellar, an RPC that returns no `closeTime` from `getLatestLedger` stalls this way at every pass. Have a guardian watch by hand until `monitor recovered`. |
| `Sepolia monitor stalled: the RPC refused the log query (too many results, or rate limited) at block B; the watch stops before it (…)` | A range too full for the provider is split down to single blocks; this one block still cannot be read, or the provider rate-limits. The cursor rests just before B, and no block is skipped. If it is a rate limit, it recovers by itself. Otherwise read block B's registry, factory, payout, escrow and vault logs by hand (Etherscan or another provider) and act on them, then switch the RPC to a provider that returns that block's logs. |
| `… monitor recovered` | The episode is over. Read the pages that follow: they cover the gap. |
| `Stellar monitor: ledgers A..B were never watched (older than the RPC retains), so nothing that happened in them was paged; it resumes at ledger B+1. ACTION NEEDED: check those ledgers by hand.` | The co-signer was down longer than the RPC's event retention (about 7 days on the public RPC). Check the registry's and the vaults' events in that range by hand, with Stellar Expert or a full-history provider. |
| `Sepolia factory stamps cosigner X / cold Y, this co-signer is A / cold B` (at start) | The key mismatch check. The factory was rotated (`KeysChanged`), or `/etc/settlx-cosigner/env` is wrong (`SEPOLIA_COLD`, wrong key file). Find out which. If the webhook is also down, the service crash-loops: see §9.6. |
| `Stellar registry stamps cosigner … this co-signer is …` | The same, on Stellar (`keys()`, `STELLAR_COLD`). |
| The dead-man check's "down" alert (from the heartbeat service, not the webhook) | No healthy pass for period plus grace: the co-signer is down, crash-looping, hung, or a watch keeps failing or is behind. See §2.7. |

**Not paged:** `Executed` and `executed`; the payout's `Paid`, `Funded` and `Parked` and the escrow's `Deposited` and `Swept`, except as float transfers above `PAYOUT_ALERT_ABOVE`; RPC errors that recover within the stall window; a heartbeat ping that failed (logged as `heartbeat not delivered: …`, sent again after the next pass); and the deal-engine's own failures. Those are in the deal-engine log.

**Not watched at all: the admin's own configuration.** The monitor watches the custody contracts, not the admin itself. On Sepolia a Safe owner added or removed, a threshold change, a module enabled or a guard set (`AddedOwner`, `RemovedOwner`, `ChangedThreshold`, `EnabledModule`, `ChangedGuard`) pages nothing; on Stellar neither does a `set_options` on the admin account (signers, weights, thresholds). `custody:check` catches the result (§6.3), but only when someone runs it. Until a watch on the Safe (`SEPOLIA_ADMIN`) exists, which is an accepted follow-up, run `custody:check` after every planned admin change and at every drill (§7), and have the key holders read the Safe's and the admin account's history on Etherscan and Stellar Expert.

---

## 9. Operator notes and known limitations

### 9.1 Units of the co-signer's limits

The co-signer **compares** amounts in each network's base units: stroops (7 decimals) on Stellar, USDC base units (6 decimals) on Sepolia. Its env file takes **whole tokens**, and the service multiplies them by `10^SEPOLIA_DECIMALS` (default 6) and `10^STELLAR_DECIMALS` (default 7). `PAYOUT_ALERT_ABOVE` is whole tokens too, converted the same way; its page prints base units.

On Stellar, the co-signer compares the `i128` amount in the Soroban entry, which is in stroops. The deal-engine plans in 6-decimal rail units and converts to stroops on the way out.
- Do not set `STELLAR_DECIMALS=6` to "match" the deal-engine.
- Do not write limits in stroops.
- Verify that the SAC's `decimals()` is 7 (§5.4). The co-signer also reads both tokens' decimals at start and refuses to start on a mismatch (§2.6).

The audit log stores amounts in each network's base units: stroops on Stellar, 6-decimal units on Sepolia.

### 9.2 Two copies of the Sepolia hot ceiling

`RAILS_SEPOLIA_HOT_CEILING` (deal-engine, read by `custody:check`) must equal the co-signer's `SEPOLIA_HOT_CEILING`. Nothing compares them, so change both in one reviewed change (§3).

### 9.3 A never-proposed EVM refill holds co-signer headroom

An EVM signature never expires. The co-signer counts every refill it signed as pending until the vault marks that id spent, that is, executed or cancelled. If a signature is never proposed, its amount stays counted against `SEPOLIA_HOT_CEILING` forever. Restarting does not help: the count comes from the audit log. Stellar authorisations expire with their `validUntilLedger`, so Stellar is not affected.

- **Symptom:** refills refused with "refill would overfill the hot wallet" while the hot balance is well below the ceiling.
- **Find them:**
  ```bash
  jq -c 'select(.network=="ethereum-sepolia" and .reason=="REFILL" and .decision=="signed") | {at,vault,to,amount,id}' /var/lib/settlx-cosigner/audit.log
  ```
  The part of `id` after the colon is the transfer id. On Etherscan, the vault's `spent(id)` is false and `pending(id)` is empty for each one still held.
- **Release one:** propose it, then cancel it.
  1. The salt is the deal-engine move's `ref`: the `rail_vault_moves` row with the same vault, `to` and amount (the row's in mirror units, the log's in token units: the same figure on a 6-decimal token), for which the vault's `transferId(to, amount, ref)` equals the id.
  2. Build the payload with that salt: `custody:sign build --chain evm --chain-id 11155111 --vault <vault> --kind transfer --to <to> --amount <amount> --decimals 6 --salt <ref> --owners <owner0>,<owner1>,<owner2> --out release.json`, with the audit log's amount (token base units). Its printed id must equal the audit log's id.
  3. Owner 0 signs on the deal-engine host: `custody:sign:host owner0 --payload release.json --out owner0.sig.json`. The key is decrypted in memory for that vault only and checked against the vault's recorded owner 0. It is never written or printed.
  4. The cold key signs `release.eip712.json` on its hardware wallet.
  5. `custody:sign combine --payload release.json --sig owner0.sig.json --sig 0x<cold signature>`, and anyone submits `propose`. The page is low priority, because the id is in the co-signer's log.
  6. The cold key `cancel`s it (§4.2). Or, if the refill is still wanted, let it run and `execute` after the delay.
- **Never edit the audit log.** Any edit breaks the hash chain, and the service refuses to start.
- **Two guardians can pin this headroom on purpose.** Two colluding guardians, or two stolen guardian keys, can watch for the deal-engine's refill `propose` and front-run it by declaring that vault's owner 0 (a vote, then the second vote). The proposal then reverts, and its co-signature stays counted until a cold-key ceremony spends its id, one ceremony per signature. Repeated, this pins the whole ceiling and stalls refills even after the guardians are removed. Stellar is not affected. The answer is the one above, per signature, and the guardian removal (§4.5).

### 9.4 A Sepolia move that fails after co-signing is re-broadcast, not written off

An EVM co-signature never expires, and the co-signer counts a signed refill against `SEPOLIA_HOT_CEILING` until the vault marks its id spent (§9.3). So the deal-engine never simply writes off a move the co-signer signed:
- The co-signature is stored in the move's `rail_vault_moves.signed` before the proposal is broadcast. A crash between signing and sending does not lose it.
- **Certainly not sent** (`estimateGas` reverts, the operator is out of gas, a nonce error, a reverted transaction): the move stays PROPOSED and unconfirmed. The next reserve pass broadcasts the same `(to, amount, ref)` again with the stored signature. It never asks the co-signer again.
- **Outcome unknown** (no receipt within `RAILS_TX_WAIT_MS`, default 10 min, or an RPC error after sending): the move stays unconfirmed, and each pass looks it up on the chain. If it is still absent after its 1 h deadline, it is re-broadcast the same way.
- Re-broadcasting is safe: the vault accepts a transfer id once, so a late original and a re-broadcast can never both land. The worst case is a second transaction that reverts and costs gas.
- Stellar is not affected: its authorisations expire within about 10 minutes, and the co-signer stops counting them then.

**When it can never be broadcast.** The move is marked FAILED when any of these holds:
- the vault's owner 0 (the server key) has been declared;
- the vault's owner 1 (the co-signer key) has been declared;
- the destination has been declared;
- the destination is no longer listed.

Its error starts with the cause (`source server key declared`, `source co-signer key declared`, `destination declared` or `destination no longer a destination`).
- **A refill:** the error says that **the co-signer still counts the signature until it is spent or the cold-key ceremony uses it**. That is literal: the refill's amount stays counted against the hot ceiling, and later refills may be refused with "refill would overfill the hot wallet".
- **A rotation drain:** the co-signer counts refills only, so the error says the signature holds no headroom. It stays usable by the cold-key ceremony until its id is spent, like a refill's.

The rest of this section concerns refills.
- The co-signature is kept in that FAILED row's `signed` column. Do not delete the row.
- **Only owner 0 declared, destination still listed:** the cold-key ceremony can use it, with `custody:sign` (§4.8):
  1. `custody:sign build --chain evm --chain-id 11155111 --vault <vault> --kind transfer --to <to_address> --amount <amount> --decimals 6 --salt <ref> --owners <owner0>,<owner1>,<owner2> --out ceremony.json`, with the row's `to_address`, `amount` and `ref`. The row's amount is in mirror units (6 decimals): on a chain whose token has more, `--amount` is it times 10^(decimals - 6), and the printed tokens must equal the row's.
  2. The cold key signs `ceremony.eip712.json` on its hardware wallet.
  3. `custody:sign combine --payload ceremony.json --sig 0x<cold signature> --cosigner-sig <the row's signed>`. The tool checks that the stored co-signature is over this very digest and by owner 1, the co-signer (it needs `--owners`), then prints `propose(to, amount, ref, sigCold, <signed>)`. Anyone submits it.
  4. Either let it run and `execute(id)` after the delay, or have the cold key `cancel(id)` (§4.2). Either way the id is spent, and the co-signer stops counting it on its next request.
- **Destination declared or delisted:** `propose` reverts, so the id can never be spent. Its amount stays counted for good. Record it, and take it into account at the next limits review (§3).
- **Co-signer key declared:** its signature can never be used. This is the stamped-key incident (§4.4): the co-signer is replaced, and what the old one counted no longer matters.
- **Watch for:** FAILED Sepolia moves in the reserves panel whose error says the co-signer still counts the signature.

Still not covered:
- A co-signer that signed but whose answer never reached the deal-engine (a `RAILS_COSIGNER_TIMEOUT_MS` timeout after it signed). The deal-engine never had the signature, so nothing can re-broadcast it. Release it as in §9.3.
- A move found "spent" by the lookup of an unconfirmed proposal, or after the cold key cancelled it (§4.2), is labelled EXECUTED `already-done:<id>`, although it was cancelled. Only the cancels the engine sends itself are recorded CANCELLED (§9.14). Balances come from the chain, so only the label is wrong.
- A vault created by a transaction whose receipt timed out is not recorded, and the next pass may open another. The extra vault is empty; retire it by hand.
- A co-signed move that fails for a permanent cause other than the four listed above (for example a corrupt stored co-signature) is re-broadcast every pass and never written off. A refill among them stays in the deal-engine's pending refills (`refillsPending`), so no other refill is planned in its place. **Symptom:** the same move's error repeats `co-signed, re-broadcast next pass` pass after pass. Find the cause from the revert. If it can never land, spend its id as in §9.3 (owner 0 and the cold key propose it, the cold key cancels it), then set the row FAILED by hand so the re-broadcasts stop.

### 9.5 The audit log: torn line, poisoned log, backup

**A torn last line blocks restart.** This is fail-closed by design.
- **Cause:** the host crashed in the middle of a write.
- **Symptom:** the service exits at start with `audit log broken at line N: not JSON` (or `audit log broken at line N`), and systemd keeps restarting it.
- **What it means:** a line is written and fsynced *before* its signature is handed out. A torn last line is therefore a signature that was never delivered.
- **Recovery:**
  1. `sudo systemctl stop settlx-cosigner`.
  2. `sudo cp -p /var/lib/settlx-cosigner/audit.log /var/lib/settlx-cosigner/audit.log.broken-$(date -u +%Y%m%dT%H%M%S)`.
  3. Confirm that line N is the **last** line, that it is partial JSON, and that it has no trailing newline. `wc -l` does not count a last line that lacks a newline, which a torn line always does, so count with `awk`:
     ```bash
     F=/var/lib/settlx-cosigner/audit.log.broken-<timestamp>
     awk 'END{print NR}' "$F"        # must print N
     tail -c 1 "$F" | od -An -c      # must NOT be \n: the write stopped mid-line
     tail -n 1 "$F" | head -c 400    # the partial JSON
     ```
     - Proceed only for "not JSON" on the last line. If the broken line is not the last, or the message is a hash mismatch (`audit log broken at line N` without "not JSON"), **stop**. That is tampering, not a crash. Page the key holders and compare with the off-host copies.
  4. Compare with the latest off-host copy (§2.5). The off-host copy must be a prefix of the local file up to line N−1, and its last hash must appear in the local file.
     - If the off-host copy has lines the local file lacks, lines were cut. That is an incident.
  5. Remove exactly the torn last line, and check what is left:
     ```bash
     sed '$d' "$F" | sudo tee /var/lib/settlx-cosigner/audit.log > /dev/null   # drops the last line, newline or not
     awk 'END{print NR}' /var/lib/settlx-cosigner/audit.log                    # N-1
     tail -c 1 /var/lib/settlx-cosigner/audit.log | od -An -c                  # \n
     cmp -n "$(stat -c %s /var/lib/settlx-cosigner/audit.log)" /var/lib/settlx-cosigner/audit.log "$F" && echo prefix-ok
     ls -l /var/lib/settlx-cosigner/audit.log                                  # still cosigner, -rw-------
     ```
     Writing through `tee` into the existing file keeps its owner and mode.
  6. A second key holder reviews the result. Then `sudo systemctl start settlx-cosigner` and confirm `cosigner listening`.

**`audit log unavailable; restart required` (HTTP 503).**
- **Cause:** a write failed, for example a full disk or an I/O error, or a short write (`audit log short write: N of M bytes`: the disk took only part of the line). The log is "poisoned" for this process, and nothing more is signed: no signature is handed out for a line that was not fully written.
- **Remedy:** fix the disk, then restart. On start the file is re-read and re-checked; if the failed write left a torn line, follow the steps above.

**Refused requests are aggregated.** At most one line per network and refusal reason per minute is written, and it carries `count`: itself plus the refusals of the same kind suppressed since the previous line. A flood of refused requests therefore grows the log by a few lines a minute, not one per request. Refusals pending when the process stops are lost (only their count would have been written). Lines written before this change have no `count` and still verify.

**The log is read line by line at start**, so a large log no longer fails to load as one string. A line longer than 64 KiB is refused as broken.

**Signed lines still grow without bound under a compromised deal-engine host.** With the HMAC key, that host can have the co-signer sign at will within policy: SPREADs or ROTATIONs between listed co-owned vaults with fresh salts (only the per-move limit applies), or 1-unit refills until the pending sum reaches the ceiling. Each one is written, fsynced and kept in memory as a signed id. Nothing moves outside the vault set and the ceiling, but the file and the process's memory grow. Watch the log's size and the rate of `signed` lines; a burst nobody can tie to the reserves panel is a sign the deal-engine host is taken: replace the HMAC key (a new one made as in §2.2, on both hosts).

**Backup.** Hourly, off-host, to a bucket the deal-engine host cannot write (§2.5).
- The off-host copy is the only way to detect lines cut off the end.
- The log is also the co-signer's memory: its 24 h totals and pending refills come from it. If the log is lost, the co-signer forgets what it signed. Do not recreate the log from scratch; restore it from the backup.

### 9.6 Webhook down at startup plus a key mismatch: crash loop

At start, the co-signer pages any stamped-key mismatch (§8). If the webhook is down at that moment, the page throws, the process exits 1, and systemd restarts it: a loop.
- **Symptom:** `journalctl -u settlx-cosigner` repeats `alert webhook answered HTTP …` (or a fetch error) right after start.
- While it loops, **nothing is co-signed and nothing is monitored.**
- **Remedy:**
  1. Restore the webhook. The mismatch page then goes out.
  2. Treat the mismatch as an incident in its own right: an unplanned `KeysChanged`/`keys`, or a wrong `SEPOLIA_COLD`/`STELLAR_COLD`/key file.
  - Never set `COSIGNER_DEV_NO_WEBHOOK=1` on the real host to get out of it.

A webhook that rejects one particular message (4xx) also stalls that watch's cursor, because delivery is at-least-once. Expect a stall page; fix the webhook side.

### 9.7 Dust blocks vault retirement

`factory.retire` (EVM) and `retire_vault` (Stellar) refuse any non-zero balance.
- Anyone can send 1 wei or 1 stroop to a vault to keep it from retiring.
- On Stellar, the drain moves the balance rounded down to the deal-engine's 6-decimal units, so an outside deposit that is not a multiple of 10 stroops leaves dust.
- **Effect:** the vault stays ROTATING, with its one owner-0 key row. The log shows a retire failure on each pass. `custody:check` accepts this, as it is a live vault.
- **Remedy:** none in the tooling. It is a nuisance, not a loss. A contract change (a retire tolerance, or a dust sweep) is owed.

### 9.8 The co-signer's RPC endpoints must be independent

See §2.1. If the co-signer used the deal-engine's RPC, an attacker on the deal-engine host who controlled that RPC could feed it false facts: listings, owners, balances, settlement state.

Each one must also be **a single node, not a load-balanced endpoint**, on the co-signer and on every guardian's watcher (§2.1). Behind a balancer the co-signer's two reads of a refill request can come from different heights, which can let the hot wallet pass its ceiling, and the Sepolia watch can skip blocks a lagging backend did not have yet.

### 9.9 Migration notes

- **Phase 6 recovery:** set `"phase": 3` in the state file (§5.7).
- **The operator key's legacy roles** (SWEEPER, PAYER) are renounced in phase 5 too. That is expected, and it does not affect v2: preflight refuses a legacy address that equals a v2 contract.
- **Crash windows:**
  - A crash between creating a v2 vault and storing it can leave an empty spare v2 vault whose owner-0 key was never stored.
  - The same crash in normal running loses that vault's owner-0 key. That is a known driver gap: the key is persisted only after the create confirms.
  - No funds are at risk either way. Two guardians, or the multisig, can declare the orphan vault's address to delist it.

### 9.10 Files never to commit

`services/deal-engine/.gitignore` lists `migrate-custody-v2.state.json` and `custody-*.json`. In the private blockchain repo, `custody-*.json` is already ignored.

### 9.11 Smaller notes

- The deal-engine's reserves panel and `refillReadyAt` show an unconfirmed move's deadline as its ETA.
- After a co-signer restart, pending refills may be over-counted until the first request re-reads their state. That errs on the safe side.
- A deploy, co-signer or monitor error can include an RPC URL with its API key. Treat journals as sensitive.
- `ALERT_WEBHOOK_URL` and `HEARTBEAT_URL` are checked at start only as absolute http(s) URLs, never called. Test the webhook with a deliberate stall or in the drill, and the heartbeat by its first ping (§2.6).
- The co-signer refuses Stellar authorisations valid for more than 120 ledgers (~10 min) ahead. A `custody:sign` payload for the co-signer must be built with `--valid-until-ledger` inside that window.
- The client waits `RAILS_COSIGNER_TIMEOUT_MS` (default 75 s) and never retries.
- A refill destination only needs to be the configured hot wallet and listed. A new hot/payout destination can be listed only by the multisig, and waits 24 h.

### 9.12 RPC unavailable at start: crash loop

At start, the co-signer reads its RPCs:
- the chain id, the payout's `token()`/`maxPayout()`/`feeBps()` and the factory's keys on Sepolia;
- the passphrase and the registry's `keys()` on Stellar;
- the token's and the SAC's decimals on both (a mismatch with `SEPOLIA_DECIMALS` / `STELLAR_DECIMALS` also stops the start: fix the variable, §2.6).

If any read fails or times out (15 s), the process exits 1 and systemd restarts it 10 s later (`Restart=on-failure`): a loop.
- **Symptom:** `journalctl -u settlx-cosigner` repeats an RPC error or `… timed out after 15000 ms` right after start, with no `cosigner listening` line.
- While it loops, **nothing is co-signed, nothing is monitored and no heartbeat is sent**: the dead-man check (§2.7) alerts after period plus grace. The deal-engine's refills fail with a co-signer timeout.
- **Remedy:**
  1. Check the RPC endpoint on its own: from the host, `curl` it with a JSON-RPC call.
  2. Restore it, or switch `SEPOLIA_RPC`/`STELLAR_RPC` to this host's backup provider account. It must still be independent of the deal-engine's (§2.1, §9.8).
  3. The loop ends by itself once the reads succeed, and the monitor resumes from its cursors: nothing is lost unless the Stellar outage outlasts the RPC's retention (§8).
  4. Until then, guardians rely on their own watchers (§4.7) or watch by hand.
  - Do not disable a network to get out of the loop unless it is truly unused. Its watch stops with it.

A failure *after* start does not loop: a failing poll pages a stall (§8) and stops the heartbeat, and signing requests answer with an error.

### 9.13 `PAYOUT_ALERT_ABOVE` does not catch a max payout

- **Page (URGENT):** `Sepolia payout: PAYOUT_ALERT_ABOVE does not catch a max payout: lower it. (threshold T, maxPayout M, fee F bps: a max payout's net leg is N; …)`.
- **When:** once by the first Sepolia pass after a start, after every `MaxPayoutScheduled` whose value would leave the threshold at or above its net leg (a delay before it applies), and after every `MaxPayoutSet` that does.
- **What it means:** a stolen payer key could pay `maxPayout` at a time, and no single transfer would page. The co-signer keeps running and signing; only the float watch is blind to max-size payments.
- **Remedy:**
  1. If the `MaxPayoutScheduled` or `MaxPayoutSet` was not planned, treat it as in §8 first: two guardians declare the payout before the raise is due, and a guardian pauses it meanwhile. A raise already applied is cut back by the Safe at once (`setMaxPayout` to a lower value).
  2. Otherwise set `PAYOUT_ALERT_ABOVE` in `/etc/settlx-cosigner/env` below `N` (in whole tokens), well below for a margin.
  3. Restart the co-signer, and confirm that no new warning arrives after the first pass.
  4. Each guardian makes the same change on their own watcher (§4.7).

### 9.14 A confirmed move that can never execute is cancelled by the engine

A move whose delay is over is executed by the next reserve pass. When that `execute` reverts (a certain refusal, not an unknown outcome), the engine asks whether the cause can ever clear:
- its destination is declared compromised;
- its destination is no longer a destination (delisted or removed);
- its source vault holds less than the amount, and no PROPOSED move is on its way into that vault.

If one holds, the engine cancels the move on the chain with owner 0 (EVM `cancel(id, sig)`, Soroban `cancel(owner0, id)`), and records it CANCELLED with the cause: `cancelled by the engine (<tx>): <cause>`. A CANCELLED move no longer counts as pending out of its source, pending into its target, or a refill on its way, so the planner can plan around it: a refill to a payout that was replaced is followed by one to the new payout, and a drained vault can retire. Before the cancel is sent, the move is marked: its raw `error` column starts with `[cancelling] `. A move carrying the mark is never executed; if the cancel's outcome is unknown, the next pass looks it up, and a spent id then reads CANCELLED (`cancelled by the engine: <cause>`), never EXECUTED.

**When the engine does not cancel:**
- **Owner 0 is declared.** It can no longer cancel. The move stays PROPOSED and keeps counting; the log says `reserve move stuck: <id> <cause>`, at most once an hour per move. The cold key cancels it (§4.2); the engine then records it EXECUTED `already-done:<id>` (§9.4).
- Whether owner 0 is declared cannot be read: nothing this pass, and a log line says so.
- The execution's outcome is unknown (a timeout, an RPC error after sending): it may have executed, so it is looked at again next pass, never cancelled.
- The source is short but something is on its way into it: the move waits for that one.
- Any other revert: logged `<network>: move <id> could not run yet`, at most once an hour, and retried every pass. Find the cause from the revert.
- The cancel itself is refused (for example, the stored owner-0 key does not match the vault's owner 0): the mark is cleared, the error says the cancel was refused, the cancel is tried again every pass, and `could not be cancelled` is logged at most once an hour.
- An unconfirmed proposal (not known to be on the chain) is not cancelled; it follows §9.4.

**Known label errors.**
- A move the cold key cancels reads EXECUTED, as above.
- `execute` is open to anyone. If an earlier cancel of ours was lost and the cause cleared meanwhile (the destination listed again, or tokens sent to the source), a third party's execute can spend the id, and the move then reads CANCELLED `cancelled by the engine: …` although the money moved. Balances come from the chain, so only the label is wrong. When in doubt, look up the id's `Executed` or `Cancelled` event on the vault.
- The balance cause is treated as permanent. A sweep into the source after the revert could have made the move executable again; the engine cancels it anyway and plans afresh. Nothing is lost.

### 9.15 One reserves pass at a time

Each reserves pass holds a Postgres session advisory lock for its rail, for the whole pass, on one reserved connection: `pg_try_advisory_lock(hashtext('rails-reserves:<network>'))`. Two passes at once (the background tick and "rotate now", or two processes) would each plan the same drains, refills and new vaults twice.
- The background tick skips a rail whose lock is held, and logs `reserves: <network>: skipped, another reserves pass is running`.
- "Rotate now" (`POST /v1/rails/reserves/<network>/rotate`) answers `409` with code `RESERVES_PASS_RUNNING` and the sentence "a reserves pass is already running on this rail; nothing was rotated, try again once it ends". Nothing was rotated: press it again once the pass ends.
- **A hung pass holds the lock until it ends.** A pass waits up to `RAILS_TX_WAIT_MS` (10 minutes) for each receipt, so a slow chain can hold it for a long time. Meanwhile the tick skips that rail every 15 s and "rotate now" answers 409. That is by design: never two passes.
- **If the unlock fails** on a live connection, the connection still goes back to the pool holding the lock, and every pass on that rail skips until postgres-js closes it (its `max_lifetime`, 30 to 60 minutes). If the rail keeps skipping with no pass running, find the holder and end its session:
  ```sql
  SELECT l.pid, a.state, a.query_start, a.query FROM pg_locks l JOIN pg_stat_activity a USING (pid)
   WHERE l.locktype = 'advisory' AND l.objsubid = 1
     AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtext('rails-reserves:ethereum-sepolia')::bigint;
  -- then, only for a session no pass is using: SELECT pg_terminate_backend(<pid>);
  ```
  (`stellar-testnet` for the Stellar rail.)
- Conversely, if the reserved connection's socket drops mid-pass, Postgres frees the lock while the pass carries on, and a second pass may overlap it. This is rare; a doubled plan then shows as two moves out of one vault, and the one that can never execute is cancelled by the engine (§9.14).

### 9.16 A testnet registry with a delay of 0

A registry deployed with a delay of 0, which the contracts allow on test chains but neither deploy script does (both refuse a vault delay that is not a positive whole number), can never complete a guardian vote: a vote counts for one delay, so for no time at all. Only the multisig can declare on such a registry. Never deploy one outside a unit test.

### 9.17 A vault whose stamped pair is not SettlX's

The deal-engine reads every vault's owner 1 and owner 2 from the chain, each pass (never from `rail_vaults.owners`), and compares them with `RAILS_<NET>_COSIGNER` / `RAILS_<NET>_COLD`, or during a planned replacement the next pair (§4.9). A vault that does not carry one of them:
- is never swept, parked or drained into, and is never a refill source, whatever its status;
- is logged at most once an hour as `<network>: vault <id> carries stamped keys that are not SettlX's (<owner1>, <owner2>): the multisig changed the keys; …`;
- if ACTIVE, gets a replacement (once the factory stamps SettlX's pair again) and is drained into it, but only while its owner 1 is still SettlX's co-signer; then retired once empty, like any rotating vault. Otherwise its money, if any, is a human's to move (owner 0 and whichever stamped key is SettlX's, §4.8), and two guardians declare any address a transfer out of it is proposed to (§4.2).

The engine opens no vault while the factory or registry stamps another pair: the replacement or new vault it plans fails with `the factory stamps keys that are not SettlX's (…)` (`the registry stamps …` on Stellar), at most once an hour, and nothing is sent. Deposits stay in the escrow and float in the hot wallet meanwhile.

A vault that comes back with another pair anyway (the keys changed while it was being built) is recorded **QUARANTINED**: kept with its owner-0 key, which can cancel a transfer out of it, but in no plan at all, neither filled, drained, replaced nor retired. `custody:check` reports it each run. Once it is confirmed empty and nothing is pending out of it: retire it on the chain (Sepolia: the operator's `factory.retire(<vault>)`, or the Safe's `remove`; Stellar: the creator's `retire_vault`), then `UPDATE rail_vaults SET status = 'RETIRED', retired_at = now() WHERE address = '<vault>' AND status = 'QUARANTINED'` and `DELETE FROM rail_vault_keys WHERE vault_id = (SELECT id FROM rail_vaults WHERE address = '<vault>')`.

`custody:migrate` applies the same rule to every v2 vault it sends to, and quarantines a vault it builds with another pair, stopping the run.

### 9.18 Reserves at risk

Money in a vault the deal-engine cannot move is not a reserve. The engine reports it as **at risk**, never as held, so a rail never looks covered because of it.

A vault is **movable** only if all of these hold:
- its status is neither RETIRED nor QUARANTINED (§9.17);
- its owner 1 and owner 2, read from the chain each pass (§9.17), are SettlX's pair, or during a planned replacement the next pair (§4.9).

Every other vault that is not RETIRED is not movable, and what it holds is at risk. That covers a QUARANTINED vault, a vault whose pair is not SettlX's (whether or not owner 1 is still the co-signer, so even one the engine can drain into a replacement), and a vault whose keys could not be read this pass.

What changes for a vault that is not movable:
- `GET /v1/rails/reserves`: the vault has `movable: false`; the rail's `held` is the hot wallet, the deposits not yet swept and the movable vaults; `atRisk` is the sum of the others; `covered` is `held >= backing + owed`; `shortfall` is `backing + owed - held` when positive, else 0. The reserves panel shows "At risk: X in vaults SettlX cannot move. To make good: Y." while either is not 0.
- `GET /v1/rails/map`: `held` and `inVaults` count movable vaults only, `atRisk` is shown beside them, and `covered` is judged on that `held`.
- The capacity the withdrawal limits offer counts movable vaults only, so no one is offered money the engine cannot pay out. The hot wallet's target ignores the others too, in the planner as in the report, except a vault whose keys could not be read this pass: the planner keeps it in the target, so one failed read does not park the hot wallet's float into vaults and leave withdrawals waiting a vault delay for the refill.
- A vault whose keys could not be read carries `unreadable: true` in the report and on the map, and the panel says "could not read its keys" instead of "SettlX cannot move it". It is still counted as at risk until it reads again (likely an RPC fault); each request path logs the failure at most once an hour per vault.
- The engine logs, at most once an hour for an unchanged set of vaults per network (and at once when a vault joins the set): `reserves: <network>: <amount> sits in vaults SettlX cannot move (<ids>): it is not counted as held; unless the engine drains it into a vault of its own, it is a loss to make good (runbook §9.18)`.

What is at risk in a QUARANTINED vault, or in a vault whose owner 1 is no longer SettlX's co-signer, is a loss to be made good, from the insurance or the company's own funds, and reported as one; it is not a reserve and is not recovered by waiting. A vault whose owner 1 is still the co-signer but whose owner 2 is not SettlX's cold key is different: the engine replaces it and drains it (§9.17), so its balance is at risk only until that drain executes, one vault delay later, and becomes a loss only if the drain fails (the foreign owner 2 can cancel it: then the multisig declares that key, §4.4). Do not top the rail up for it before the drain has had its chance, or the rail ends over-funded. A vault unreadable this pass is neither: it reads again, or it is investigated as an RPC fault. The escrow's own balance counts as held, as deposits not yet swept; while an unplanned escrow `RoleChangeScheduled` is pending it is exposed as runbook §4.2 says, and is not shown as at risk. Making it good means paying into the rail's hot wallet or a vault carrying SettlX's pair, where the engine can move it. The keys are a separate job, handled by §4.4 and §8 (`KeysChanged` / `keys`): once the money is back in a vault the engine can move, `atRisk` falls with it, and the shortfall closes as `held` rises.

### 9.19 The Stellar asset read has no per-pass cap

The Stellar monitor learns of money arriving in a vault by reading every transfer of the rail asset's contract (`STELLAR_ASSET_CONTRACT`) and keeping those whose recipient the registry built (a vault list cannot be put in the filter: the registry is the only authority, §8). One pass follows the cursor to the head with no cap, and asks the registry once per distinct contract recipient. That is fine on the testnet rail. A busy mainnet asset, or a monitor that was down for days (the RPC keeps about 7 days of events), would read a very large range in one pass, and a failed read restarts it from the saved cursor. Before pointing the monitor at a mainnet asset, add a per-pass cap on the transfer read (read in ledger windows, as the EVM side does), or a persisted vault list.

### 9.20 Every Sepolia pass fails with `pruned history unavailable`

**Symptom.** The deal-engine logs `rails pass failed: ethereum-sepolia` on every pass. The error is `pruned history unavailable` (code 4444), from an `eth_getLogs` on the escrow address, with a `fromBlock` far behind the head. Deposits are not credited.

**Cause.** The deposit scanner reads the escrow's logs from its saved cursor (`rail_cursors` row `ethereum-sepolia:<escrow>`), or from `RAILS_SEPOLIA_START_BLOCK` when there is none. A public RPC answers old ranges from only some of its nodes, or not at all. After a cut-over this is usually a `RAILS_SEPOLIA_START_BLOCK` left at the legacy value (§5.6), so the scan starts weeks before the escrow existed. The scanner resumes from a saved cursor even when it is below the start block, so once the build has run, fixing the variable alone does not help.

**Fix.**
1. Set `RAILS_SEPOLIA_START_BLOCK` to the v2 registry's deploy block (`custody-11155111.json`, or the registry's creation transaction on Etherscan).
2. Stop the deal-engine.
3. Read the cursor: `select name, block from rail_cursors where name = 'ethereum-sepolia:<escrow>';`. Delete that row only if its block is below the start block.
4. Start the deal-engine. The row comes back at the start block and climbs to the head within a few passes. After that the log shows no `rails pass failed`.

If the cursor is already past the registry's deploy block and the error persists, the RPC itself is at fault: use a node that keeps the history (§2.1).

### 9.21 Back-to-back suppliers: the SecureX hot wallet's key and a supplier row stuck DUE

Since 2026-11-26 every back-to-back sale's escrow holds a **rider** (`DealEscrow.setRider`, spec `docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md`). Its payee is the SecureX hot wallet's address (`SECUREX_HOT_WALLET_KEY`) as it was when the trader accepted and the sale was funded. Each release of the sale pays the supplier's share (the carve-out) to that address, and the deal-engine pays the supplier from it only while that address is still its hot wallet. An escrow takes one rider and it cannot be changed.

**Rule: the hot wallet's key is not rotated while a back-to-back rider names it.** Before rotating `SECUREX_HOT_WALLET_KEY`:

1. List what still depends on the current address:

   ```sql
   -- Sales whose escrow holds, or is about to hold, a rider naming the current hot wallet
   SELECT l.sale_deal_id, d.state AS sale_state, l.state AS link_state,
          coalesce((d.context->>'escrowFunded')::boolean, false) AS funded
   FROM deal_links l JOIN deals d ON d.id = l.sale_deal_id
   WHERE l.state IN ('LINKED', 'ACTIVE');
   -- Supplier rows the escrow paid into the hot wallet and SettlX has not paid out yet
   SELECT sale_deal_id, seq, channel FROM b2b_supplier_payouts WHERE status = 'DUE';
   ```

2. Wait until every ACTIVE link is CLOSED (its sale completed and its supplier paid, or its sale refunded), every LINKED link of a funded sale has gone ACTIVE and then CLOSED, and no row is DUE. A LINKED sale that is **not** funded holds no rider yet: after the rotation its funding is refused with a message asking the trader to sign the supplier's carve-out again on the sale's page (`POST /v1/deals/:id/rider`), which repairs it. Tell those traders before rotating.
3. Rotate. Keep the old key, recoverable, until the second query has stayed empty for a while after the rotation: a release that lands on an old rider after the rotation sends its carve-out to the old address.

**A supplier row stuck DUE.** A DUE row is normally paid within a pass of its release being recorded. One that is not is alarmed once, on the platform log and in the deal-engine log:

| Alarm | Log line | Meaning and what to do |
|---|---|---|
| `B2B_RELEASE_UNRECORDED` `{ saleDealId, seq }` | `ERROR: a back-to-back sale release made on chain is not recorded in the database` | The escrow released the milestone (its release nonce is spent) but the database never recorded it, so no DUE row exists and the carve-out sits in the hot wallet unattributed. Record it from the sale's page ("Record release", passkey step-up), with the release's transaction hash; the route checks the nonce and the transaction on chain, writes the DUE row and pays the supplier. It works on a refunded or disputed sale too. |
| `B2B_SUPPLIER_UNPAID` `{ saleDealId, seq, reason }` | `ERROR: a back-to-back supplier's DUE row has failed on every pass` | The row failed on 20 passes in a row (about 5 minutes). By `reason`: `MISSING_WALLET` or `MISSING_BANK`, the purchase has no stamped supplier wallet or bank account; `MISSING_REDEMPTION`, no payout could be prepared on the supplier's chain (check that chain's rail and float); `CHAIN_READ`, the SecureX node could not be read; `NOT_RELEASED`, the database has the release but the escrow does not show its nonce spent (escalate: the two disagree); `MISMATCH`, see the next row; `ERROR`, anything else (the deal-engine log has the message). Once the cause is fixed the next pass pays the row; nothing else needs doing. |
| `B2B_CARVEOUT_MISMATCH` `{ saleDealId, reason: 'CARVE_OUT', seq }` | `ALARM: a back-to-back carve-out on chain differs from the supplier's DUE row; not paid` | The escrow's rider names another payee than the current hot wallet (typically a rotation after the sale was funded), or its carve-out differs from the row. The engine pays nothing. Read `riderOf(<escrow deal id>)` and `carveOut(<escrow deal id>, 100 + seq)` on the escrow through the operator RPC route (`POST /v1/securex/rpc`, `eth_call`). If the payee is a former hot-wallet address, the carve-out is there, under the old key. |
| `B2B_CARVEOUT_MISMATCH` `{ saleDealId, reason: 'PAYEE' \| 'TABLE' }` | (the funding answers 409) | At funding: the escrow already holds a rider other than this sale's. Nothing was funded. The escrow takes one rider, so it cannot be replaced: the sale is cancelled and the pair proposed again. |

**There is no operator route yet that pays a stuck row** (`Mainnet-Readiness.md` D12). Do not edit `b2b_supplier_payouts`, the ledger or the withdrawals by hand to clear it: the row staying DUE is the safe state, nothing is paid twice, the hot-wallet check counts it (`b2bSupplierDueInHotWallet`), and the purchase waits, not erased. Record the case (sale, seq, alarm, what `riderOf` showed) and escalate to the platform team, keeping any old hot-wallet key it involves.

---

## 10. Out of scope

Recorded here so it is not lost:

- **Host hardening of the deal-engine host** (audit R-01, R-09): moving SettlX off the shared `apps` user (passwordless sudo, docker group, co-hosted RWA-Experts and OmniSwap), and moving `DATA_ROOT_KEY` into a KMS. After this plan the deal-engine host no longer holds two keys of any vault, so a compromise of it is bounded by the co-signer's refill limits and the hot wallet. The hardening is still owed and is its own plan.
- **A windowed payout cap** inside `RedemptionPayout` (audit O-04). `maxPayout` is set at or below the hot ceiling here; a per-window limit needs a contract change of its own.
- **Single-key hot wallets** (R-06): by design. Their exposure is the hot ceiling.
