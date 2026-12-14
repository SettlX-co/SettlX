#!/usr/bin/env bash
# drill.sh SNAPSHOT_FILE [NAME...]   (two unlock shares on stdin, one per line)
#
# Restore drill (docs/runbooks/key-custody.md): restores SNAPSHOT_FILE into a throwaway OpenBao (container
# settlx-openbao-drill, same image and config as the live one, published on 127.0.0.1:8299 only, data in a temporary
# directory under /home/apps/openbao), unlocks it with the live unlock shares, then checks that each NAME (default:
# JWT_SECRET DATABASE_URL SECUREX_PLATFORM_PQ_SEED) reads the same there as in the live OpenBao, through the engine's
# own login. Values are compared by hash, never printed. The container and its data are removed afterwards, whatever
# happens. The live OpenBao is only read. From the operator's machine: ops/openbao/remote drill.
set -euo pipefail
umask 077
D=/home/apps/openbao
NAME=settlx-openbao-drill
PORT=8299
live="${BAO_ADDR:-http://127.0.0.1:8200}"
addr="http://127.0.0.1:$PORT"
snap="${1:?usage: drill.sh SNAPSHOT_FILE [NAME...]}"; shift
[ -s "$snap" ] || { echo "no snapshot in $snap"; exit 1; }
names=("$@"); [ ${#names[@]} -gt 0 ] || names=(JWT_SECRET DATABASE_URL SECUREX_PLATFORM_PQ_SEED)

shares=()
while IFS= read -r k || [ -n "$k" ]; do if [ -n "$k" ]; then shares+=("$k"); fi; done
[ ${#shares[@]} -ge 2 ] || { echo "two unlock shares are needed on stdin"; exit 1; }

! docker container inspect "$NAME" >/dev/null 2>&1 || { echo "container $NAME exists: a drill is running or was left behind"; exit 1; }
! curl -s --max-time 2 "$addr" >/dev/null 2>&1 || { echo "127.0.0.1:$PORT is in use"; exit 1; }
image=$(docker inspect -f '{{.Config.Image}}' settlx-openbao)
work=$(mktemp -d "$D/drill.XXXXXX")
mkdir "$work/data"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT

docker run -d --name "$NAME" --user "$(id -u):$(id -g)" --memory 256m --cpus 0.5 --pids-limit 256 \
  -p "127.0.0.1:$PORT:8200" -v "$D/config:/openbao/config:ro" -v "$work/data:/openbao/data" \
  "$image" server -config=/openbao/config/bao.hcl >/dev/null
for _ in $(seq 30); do curl -s --max-time 2 "$addr/v1/sys/seal-status" >/dev/null && break; sleep 1; done

# A fresh store with a throwaway key and token, used only to receive the snapshot. Held in variables, never printed.
init=$(curl -sf -X POST "$addr/v1/sys/init" --data '{"secret_shares":1,"secret_threshold":1}')
jq -c '{key: .keys_base64[0]}' <<<"$init" | curl -sf -X POST "$addr/v1/sys/unseal" --data-binary @- >/dev/null
tmp_token=$(jq -r '.root_token' <<<"$init"); unset init
for _ in $(seq 30); do curl -sf --max-time 2 "$addr/v1/sys/health" >/dev/null && break; sleep 1; done
# The snapshot comes from another store with other keys, hence snapshot-force.
curl -sf --max-time 300 -X POST -H "X-Vault-Token: $tmp_token" "$addr/v1/sys/storage/raft/snapshot-force" \
  --data-binary @"$snap" >/dev/null || { echo "OpenBao refused to restore $snap"; exit 1; }
unset tmp_token
echo "restored $(basename "$snap") into $NAME"

# The restored store is the live one's: locked under its keys until two live unlock shares open it. OpenBao reads the
# restored unlock settings (3 shares, 2 needed) only when it starts, so restart it first.
docker restart "$NAME" >/dev/null
for _ in $(seq 30); do
  s=$(curl -s --max-time 2 "$addr/v1/sys/seal-status" || true)
  [ "$(jq -r '.initialized // false' <<<"$s" 2>/dev/null)" = true ] && break; sleep 1
done
curl -s "$addr/v1/sys/seal-status" | jq -r '"restored store: initialized=\(.initialized) sealed=\(.sealed) needs \(.t) shares"'
for k in "${shares[@]}"; do # printf is a builtin: the share never shows in ps
  printf '%s' "$k" | jq -Rs '{key: .}' | curl -s --max-time 10 -X POST "$addr/v1/sys/unseal" --data-binary @- \
    | jq -r 'if .errors then "unseal refused: \(.errors | join("; "))" else "sealed=\(.sealed) progress=\(.progress)/\(.t)" end'
done
unset shares k
for _ in $(seq 30); do curl -sf --max-time 2 "$addr/v1/sys/health" >/dev/null && break; sleep 1; done
[ "$(curl -s "$addr/v1/sys/seal-status" | jq -r '.sealed')" = false ] || { echo "the restored store did not unlock"; exit 1; }

same=0
for n in "${names[@]}"; do
  a=$("$D/bin/settlx-secret" "$n" | sha256sum | cut -d' ' -f1) || a=live-unreadable
  b=$(BAO_ADDR="$addr" "$D/bin/settlx-secret" "$n" | sha256sum | cut -d' ' -f1) || b=restored-unreadable
  if [ "$a" = "$b" ]; then same=$((same + 1)); echo "$n: same"; else echo "$n: DIFFERS or unreadable"; fi
done
echo "$same of ${#names[@]} secrets read the same from the restored snapshot"
[ "$same" -eq ${#names[@]} ]
