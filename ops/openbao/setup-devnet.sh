#!/usr/bin/env bash
# setup-devnet.sh: SettlX's OpenBao on the devnet host (docs/runbooks/key-custody.md), run as the engine's user (apps)
# from a directory holding bao.hcl and the scripts beside it (ops/openbao).
#
# Starts the container (capped, published on 127.0.0.1:8200 only), initialises it with three unlock shares of which
# two unlock it, unlocks it, mounts the key-value store at secret/, and creates the deal engine's AppRole: read-only on
# secret/settlx/*, tokens of 60 s, and turns on daily snapshots (enable-snapshots.sh). Leaves the root token in
# $D/root-token (mode 600) for migrate-env.mjs; finish.sh revokes it. Prints no secret:
# shares, root token and AppRole credentials go straight into files.
#
# Refuses to run twice: an initialised OpenBao is never initialised again (that would orphan every secret in it).
set -euo pipefail
umask 077
D=/home/apps/openbao
IMAGE=openbao/openbao:2.7.3
addr=http://127.0.0.1:8200
here=$(cd "$(dirname "$0")" && pwd)

[ ! -e "$D/data/raft" ] || { echo "OpenBao already holds data in $D/data: not set up again"; exit 1; }
mkdir -p "$D"/{config,data,unseal,approle,bin}
cp "$here/bao.hcl" "$D/config/bao.hcl"
for f in settlx-secret unseal.sh root-token.sh postgres-compose snapshot.sh drill.sh enable-snapshots.sh watch.sh \
  alerts-setup.sh new-seed.sh; do
  cp "$here/$f" "$D/bin/$f"; chmod 700 "$D/bin/$f"
done

docker run -d --name settlx-openbao --restart unless-stopped \
  --user "$(id -u):$(id -g)" --memory 256m --cpus 0.5 --pids-limit 256 \
  -p 127.0.0.1:8200:8200 \
  -v "$D/config:/openbao/config:ro" -v "$D/data:/openbao/data" \
  "$IMAGE" server -config=/openbao/config/bao.hcl >/dev/null
for _ in $(seq 30); do curl -s --max-time 2 "$addr/v1/sys/seal-status" >/dev/null && break; sleep 1; done
curl -s --max-time 2 "$addr/v1/sys/seal-status" | jq -c '{initialized, sealed, version}'

# Three unlock shares, two needed. Straight into files, never printed.
init=$(curl -sf -X POST "$addr/v1/sys/init" --data '{"secret_shares":3,"secret_threshold":2}')
for i in 0 1 2; do jq -r ".keys_base64[$i]" <<<"$init" > "$D/unseal/share-$((i + 1))"; done
jq -r '.root_token' <<<"$init" > "$D/root-token"
unset init
"$D/bin/unseal.sh" "$D/unseal/share-1" "$D/unseal/share-2"

api() { # api METHOD PATH [JSON]: as root, output discarded unless asked for
  curl -sf -X "$1" -H "X-Vault-Token: $(cat "$D/root-token")" "$addr/v1/$2" ${3:+--data "$3"}
}
api POST sys/mounts/secret '{"type":"kv","options":{"version":"2"}}' >/dev/null
api POST sys/auth/approle '{"type":"approle"}' >/dev/null
api PUT sys/policies/acl/settlx-deal-engine \
  "$(jq -nc '{policy: "path \"secret/data/settlx/*\" { capabilities = [\"read\"] }"}')" >/dev/null
# The engine reads its secrets once, at boot: a token lives 60 s and is revoked after each read (settlx-secret).
# Its credentials work only from the host (loopback, or the docker bridge a published port arrives through).
api POST auth/approle/role/settlx-deal-engine "$(jq -nc '{
  token_policies: ["settlx-deal-engine"], token_ttl: "60s", token_max_ttl: "120s",
  secret_id_ttl: "0", secret_id_num_uses: 0,
  secret_id_bound_cidrs: ["127.0.0.1/32", "172.16.0.0/12"], token_bound_cidrs: ["127.0.0.1/32", "172.16.0.0/12"]
}')" >/dev/null
api GET auth/approle/role/settlx-deal-engine/role-id | jq -r '.data.role_id' > "$D/approle/role-id"
api POST auth/approle/role/settlx-deal-engine/secret-id | jq -r '.data.secret_id' > "$D/approle/secret-id"

# No auto-unlock: the shares leave this host right after set-up (below), so after a reboot or a container restart
# OpenBao stays locked until an operator unlocks it from their own machine (ops/openbao/remote unseal).

# Daily snapshots (encrypted; useless without two unlock shares), and the first one.
"$D/bin/enable-snapshots.sh" "$D/root-token"

curl -s "$addr/v1/sys/seal-status" | jq -c '{initialized, sealed, version, storage_type}'
ls -l "$D/unseal" "$D/approle" "$D/root-token" | awk '{print $1, $NF}'
echo "Next, from your own machine: ops/openbao/remote take-shares <host> <private dir>. It copies the three unlock"
echo "shares off this host, checks each copy, then shreds them here. Revoke the root token once the secrets are in."
echo "Then connect the alerts: ops/openbao/remote alerts <host> <bot token file> (docs/runbooks/key-custody.md)."

