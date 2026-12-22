# Key custody runbook: OpenBao and the post-quantum seed

Where the deal engine's platform secrets live, how to operate the key manager, and how SettlX's post-quantum seed is generated, backed up and restored.

Decided 2026-12-13:
- **Key manager:** SettlX runs its own [OpenBao](https://openbao.org) (the open-source fork of HashiCorp Vault). The engine reads its secrets through `SECRET_PROVIDER=command` (`services/deal-engine/src/secrets.ts`).
- **Seed backup (option A):** the seed is split into three SLIP-39 shares, any two of which rebuild it. One is held by the CEO, one by a second director in another city, and one by a Swiss notary or law firm.

Code this runbook describes:
- `ops/openbao/`: the server config (`bao.hcl`), the engine's read script (`settlx-secret`), the unlock script (`unseal.sh`), the operator-side `remote` (take the shares off the host, unlock, root token), the devnet set-up (`setup-devnet.sh`), and the migration out of `.env` (`migrate-env.mjs`, `switch-env.sh`).
- `services/deal-engine/src/secrets.ts`: the secret providers. A platform secret not loaded at boot is asked of the provider on first read, which is how the command-line tools and e2e scripts find their secrets.
- `services/deal-engine/src/securex/seats.ts`: the SettlX seat's current and retired post-quantum seeds.
- `services/deal-engine/src/securex/pq-seed-hash.ts` (`corepack pnpm pq:seed-hash`): a seed's key hash, for the ceremony and the restore test.

## 1. The devnet (usecert-vps)

| What | Where |
|---|---|
| Container | `settlx-openbao`, image `openbao/openbao:2.7.3`, 256 MB, 0.5 CPU, 256 processes, restart `unless-stopped`, published on `127.0.0.1:8200` only (plain HTTP on loopback) |
| Data, audit log | `/home/apps/openbao/data` (Raft storage; `audit.log` records every request, with secret values HMAC'd) |
| Unlock shares | Not on the host. Three shares, two unlock it, kept on the operator's machine (taken off with `ops/openbao/remote take-shares`, each copy checked by hash before the host's were shredded) |
| Engine login | AppRole `settlx-deal-engine`: read-only on `secret/settlx/*`, tokens of 60 s, usable from the host only. Credentials in `/home/apps/openbao/approle/{role-id,secret-id}`, mode 600 |
| Engine config | `services/deal-engine/.env`: `SECRET_PROVIDER=command`, `SECRET_COMMAND="/home/apps/openbao/bin/settlx-secret {name}"` |
| Secrets | `secret/settlx/<NAME>`, field `value`: every platform secret the host holds (`PLATFORM_SECRETS` in `secrets.ts`) |
| Auto-unlock | None. After a reboot or a container restart OpenBao stays locked until an operator unlocks it (below) |

**Honest limits on the devnet.** The engine's login sits on the same host as OpenBao and OpenBao runs unlocked, so anyone who controls the running host can read every secret, just as with `.env` before. What leaving the shares off the host buys: a copy of the disk or a backup of the host gives OpenBao's data, still encrypted, and no way to unlock it. What the devnet gains is a single audited place for the secrets, secrets kept out of the engine's environment (`/proc/<pid>/environ`, children, core dumps), and the production setup rehearsed end to end.

**Nothing secret stays in `.env`.** Every secret the engine and its tools use is listed in `PLATFORM_SECRETS` and read through `secretOrUndefined`, and lives in OpenBao only. That covers the SecureX keys (SettlX seat, relay, lender, token admin), `DATABASE_URL` (it carries the password), `JWT_SECRET` and the vault holder keys (ECIES and ML-KEM-768). `.env` keeps plain configuration: addresses, RPC URLs, switches. `drizzle-kit` reads `DATABASE_URL` through the same provider (`drizzle.config.ts`), so migrations work too.

The engine's database container (`docker-compose.postgres.yml`) needs its password only when it is created or recreated, and it is the one inside `DATABASE_URL`. `.env.pg` is gone; run compose through `/home/apps/openbao/bin/postgres-compose` (for example `postgres-compose up -d`), which takes the password and port from `DATABASE_URL` in OpenBao. For a `psql` session: `psql "$(/home/apps/openbao/bin/settlx-secret DATABASE_URL)"`. `postgres-compose` passes the password only when the data volume does not exist yet, so the running container's configuration (`docker inspect`) holds none.

The SecureX package's own e2e (`services/securex/scripts/e2e.ts`) has no secret provider. Hand it the relay key for that one run, read through the engine's login: `SECUREX_REGISTRAR_KEY="$(/home/apps/openbao/bin/settlx-secret SECUREX_REGISTRAR_KEY)" corepack pnpm --filter @settlx/securex e2e`.

### Operations

Commands run on the host as `apps` (`B=http://127.0.0.1:8200`), except `ops/openbao/remote`, which runs on the operator's machine, where the shares are, and sends them over ssh on stdin: never in a command line, never written on the host.

- **Status:** `curl -s $B/v1/sys/seal-status | jq '{initialized, sealed, version}'`.
- **Unlock after a reboot or a container restart:** from the operator's machine, `ops/openbao/remote unseal usecert-vps SHARE_FILE SHARE_FILE`. It also starts the engine if it is not running: while OpenBao is locked the engine finds no platform secret and stops at boot (hybrid check). A running engine keeps the secrets it loaded, but command-line tools that read a secret fail until OpenBao is unlocked, and `ops/deploy-deal-engine.sh` refuses to restart the engine.
- **What the engine loaded:** after a restart, the `provider` line in `journalctl -u settlx-deal-engine` shows `"provider":"command"` and the number loaded.
- **Add or change a secret.** The root token was revoked after set-up, so first make a one-time root token from two unlock shares, from the operator's machine: `ops/openbao/remote root-token usecert-vps SHARE_FILE SHARE_FILE` (OpenBao's generate-root; the token goes into `/home/apps/openbao/root-token` on the host, never to the screen). Write the secret with the value read from a file, never typed on the command line:
  `jq -n --rawfile v FILE '{data:{value:($v|rtrimstr("\n"))}}' | curl -s -X POST -H "X-Vault-Token: $(cat ROOT_TOKEN_FILE)" $B/v1/secret/data/settlx/NAME --data-binary @-`.
  Then restart the engine and revoke that token (`curl -s -X POST -H "X-Vault-Token: …" $B/v1/auth/token/revoke-self`).
- **Generate a new seed inside OpenBao** (a 32-byte key nobody needs to see, such as the platform's ML-KEM vault-share seed): from the operator's machine, `ops/openbao/remote new-seed usecert-vps SHARE_FILE SHARE_FILE NAME`. It makes a one-time root token, has `new-seed.sh` write 32 bytes from the host's `/dev/urandom` as `secret/settlx/NAME` (refused if NAME exists; the value is never printed or put in a command line), then revokes the token and shreds its file. For `VAULT_HOLDER_PLATFORM_KEM_SEED`, then put the line `corepack pnpm --filter @settlx/deal-engine vault:holder:kem-pubkey` prints into the engine's `.env` and restart it (docs/Key-Vault.md).
- **Back up.** OpenBao holds the only copy of the platform secrets: no `.env` and no backup file has them any more. A Raft snapshot is the whole store, encrypted with OpenBao's own keys, and useless without two unlock shares, so it may leave the host.
  - *Daily, on the host:* cron runs `/home/apps/openbao/bin/snapshot.sh` at 03:17 UTC into `/home/apps/openbao/snapshots` and keeps the newest 14; each run adds a line to `snapshots/snapshot.log` (name, size, sha256, or why none was taken: while OpenBao is locked there is none). It logs in with the `settlx-snapshot` AppRole, whose policy reads `sys/storage/raft/snapshot` and nothing else. `enable-snapshots.sh` set this up (run by `setup-devnet.sh`, or once with a one-time root token).
  - *Off the host:* from the operator's machine, `ops/openbao/remote snapshot usecert-vps DIR` takes a snapshot now and copies it into DIR, checked by hash. On the devnet DIR is `%USERPROFILE%\.settlx\openbao-devnet-snapshots`. Keep off-host copies away from the unlock shares where you can: a snapshot and two shares together are every secret.
  - *Restore drill:* `ops/openbao/remote drill usecert-vps SHARE_FILE SHARE_FILE [SNAPSHOT]` restores a snapshot (the host's newest, or a local file, copied up for the drill and removed afterwards) into a throwaway OpenBao on the host (`settlx-openbao-drill`, 127.0.0.1:8299, removed afterwards), unlocks it with the live shares, and checks that `JWT_SECRET`, `DATABASE_URL` and `SECUREX_PLATFORM_PQ_SEED` read the same there as in the live store, by hash. Run it after any change to the set-up, and at least every quarter.
  - *Restore for real* (the live store is lost): stop the engine, start an empty OpenBao on the same config and data directory, initialise it with one throwaway share, unlock it, `POST $B/v1/sys/storage/raft/snapshot-force` with the snapshot and the throwaway root token, restart the container (OpenBao reads the restored unlock settings only at start-up), then unlock it with two of the real shares (`remote unseal`). The engine's login comes back with the store; `approle/role-id` and `approle/secret-id` on the host must be the ones from before.
- **Alerts (Telegram).** `/home/apps/openbao/bin/watch.sh` runs every 5 minutes from cron and messages a Telegram chat when OpenBao is locked or does not answer, when the engine's health check is not 200, when the newest snapshot is 26 hours old or more, or when secure.settlx.co stops negotiating the post-quantum TLS key exchange X25519MLKEM768. It repeats every 6 hours while the problem lasts and sends "all clear" once it is fixed. Messages name the problem, never a secret. Its log is `/home/apps/openbao/alert/watch.log`.
  - *Connect a bot (once):* in Telegram, ask @BotFather for a new bot (`/newbot`), save the token it gives into a file on your machine, and send the new bot any message from the chat that should get the alerts (for a group, add the bot to it and write there). Then, from the operator's machine: `ops/openbao/remote alerts usecert-vps TOKEN_FILE` (add the chat id as a third argument to pick a chat yourself). It checks the token, finds the chat, sends a test message, stores token and chat id on the host (mode 600) and installs the cron entry. Delete the local token file afterwards. Run it again to change the bot or the chat.
  - The token and chat id sit in `/home/apps/openbao/alert`, outside OpenBao on purpose: the watch must still speak while OpenBao is locked. The token can only post as that bot; if it leaks, revoke it in @BotFather (`/revoke`) and connect again.
- **Rotate the engine's login:** create a new secret-id (`POST $B/v1/auth/approle/role/settlx-deal-engine/secret-id`), write it to `approle/secret-id`, then destroy the old one (`POST …/secret-id/destroy`).

### Rollback

There is no `.env` to fall back to: the backups that held the secrets in clear were shredded on 2026-12-13. To undo a bad change to a secret, restore a snapshot from before it (above). To leave OpenBao altogether, read each secret through `settlx-secret` into a new `.env` on the host, set `SECRET_PROVIDER` back to `env`, and restart the engine.

## 2. Production

The same design, with what the devnet cannot give:
- **Its own server.** Nothing else runs there; only the engine's host can reach it, over TLS (`tls_cert_file` and `tls_key_file` in `bao.hcl`, no plain HTTP).
- **No unlock share on any server.** The three unlock shares are separate from the seed's shares (§3), but held by the same three people. After a restart, two of them unlock it, each entering their own share. No crontab.
- **The engine's login delivered once,** not stored beside OpenBao. Production uses a response-wrapped secret-id, or systemd credentials on the engine host.
- **Snapshots** encrypted and kept off-site, daily.
- **Alerts** as on the devnet (`watch.sh`), from a machine other than the OpenBao server too, so a dead server is noticed.
- **Root token** made from two shares only when needed, and revoked after use.

## 3. The post-quantum seed: ceremony, shares, restore

The seed (`SECUREX_PLATFORM_PQ_SEED`, 32 bytes) derives SettlX's ML-DSA-65 key. Every hybrid deal records that key's hash on chain (seat 2 of `DealEscrow.pqBindingOf`) and keeps it for life.
- If the seed is lost, SettlX's seat cannot sign for any open hybrid deal.
- If the seed leaks, whoever holds it also has SettlX's post-quantum half.

### Generation (once per seed)

1. **Machine.** An offline machine: no network, booted from a clean live USB, with Node and a copy of this repository. Two people attend; one runs the commands.
2. **Generate the seed** into a file on a RAM disk: `node -e "process.stdout.write('0x'+require('crypto').randomBytes(32).toString('hex'))" > /tmp/seed`.
3. **Key hash.** Run `corepack pnpm pq:seed-hash < /tmp/seed` and write the printed key hash in the ceremony record.
4. **Split into SLIP-39 shares, 2 of 3, with no passphrase.** Use the reference implementation `shamir-mnemonic`, installed beforehand from a verified wheel. Its CLI is `shamir create 2of3 --master-secret <hex>`; check `shamir create --help` on the machine. Each share is a list of words.
5. **Record each share** on its holder's medium:
   - CEO: stamped on a steel plate, kept in the CEO's own safe.
   - Second director: steel plate, another city.
   - Notary: printed, sealed in an envelope signed across the seal by both attendees, handed over with the release terms (below).
6. **Restore test before anything is loaded.** Rebuild the seed from two shares (`shamir recover`), then run `pq:seed-hash` on the result. It must print the recorded hash. Repeat with a different pair of shares.
7. **Load the seed into OpenBao** as `secret/settlx/SECUREX_PLATFORM_PQ_SEED` (§1, add or change a secret).
8. **Wipe.** Power off the machine (RAM disk gone) and destroy the USB. No digital copy of the seed survives outside OpenBao.

**Notary release terms (written into the deposit agreement).** The envelope goes back only on a resolution of the board, or on a written request signed by two directors. The notary keeps a record of every release. One share alone rebuilds nothing, so the notary cannot use it.

### Every year: the restore test

Two holders bring their shares to an offline machine and rebuild the seed (`shamir recover`). `pq:seed-hash` must print the hash on record, and the result goes in the ceremony record. Then wipe the machine. Rotate the pair of holders who attend from year to year.

### When a holder leaves, or a share is lost or exposed

1. **New seed.** Generate one and split it into new shares (generation above).
2. **Retire the old seed.** Move it into `SECUREX_PLATFORM_PQ_SEEDS_RETIRED` in OpenBao, set the new one as `SECUREX_PLATFORM_PQ_SEED`, and restart the engine. New deals use the new key. Open deals keep signing with the key they recorded (`seats.ts`).
3. **Drop the retired seed** once no open hybrid deal records its key hash. Then destroy its shares.

A share known to be **exposed** (not just lost) is an incident: the seed it belongs to is one share away from being rebuilt. Rotate at once.
