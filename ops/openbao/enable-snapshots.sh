#!/usr/bin/env bash
# enable-snapshots.sh ROOT_TOKEN_FILE
#
# Daily OpenBao snapshots on the devnet host (docs/runbooks/key-custody.md), run as apps with a root token (from
# setup-devnet.sh, or made with ops/openbao/remote root-token and revoked afterwards). Creates the settlx-snapshot
# policy (read on sys/storage/raft/snapshot, nothing else) and its AppRole (host-only, 5-minute tokens), writes the
# login to /home/apps/openbao/approle-snapshot, installs the daily cron entry and takes the first snapshot. Prints no
# secret. Safe to run again: it keeps an existing login and replaces the cron entry rather than adding a second one.
set -euo pipefail
umask 077
D=/home/apps/openbao
addr="${BAO_ADDR:-http://127.0.0.1:8200}"
tok="${1:?usage: enable-snapshots.sh ROOT_TOKEN_FILE}"
[ -s "$tok" ] || { echo "no root token in $tok"; exit 1; }
api() { curl -sf -X "$1" -H "X-Vault-Token: $(cat "$tok")" "$addr/v1/$2" ${3:+--data "$3"}; }

api PUT sys/policies/acl/settlx-snapshot \
  "$(jq -nc '{policy: "path \"sys/storage/raft/snapshot\" { capabilities = [\"read\"] }"}')" >/dev/null
api POST auth/approle/role/settlx-snapshot "$(jq -nc '{
  token_policies: ["settlx-snapshot"], token_ttl: "300s", token_max_ttl: "600s",
  secret_id_ttl: "0", secret_id_num_uses: 0,
  secret_id_bound_cidrs: ["127.0.0.1/32", "172.16.0.0/12"], token_bound_cidrs: ["127.0.0.1/32", "172.16.0.0/12"]
}')" >/dev/null
mkdir -p "$D/approle-snapshot" "$D/snapshots"
api GET auth/approle/role/settlx-snapshot/role-id | jq -er '.data.role_id' > "$D/approle-snapshot/role-id"
if [ ! -s "$D/approle-snapshot/secret-id" ]; then
  api POST auth/approle/role/settlx-snapshot/secret-id | jq -er '.data.secret_id' > "$D/approle-snapshot/secret-id"
fi

line="17 3 * * * $D/bin/snapshot.sh >> $D/snapshots/snapshot.log 2>&1"
{ crontab -l 2>/dev/null | grep -v 'openbao/bin/snapshot.sh' || true; echo "$line"; } | crontab -
echo "cron: $line"
"$D/bin/snapshot.sh" | tee -a "$D/snapshots/snapshot.log"
