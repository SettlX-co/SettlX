#!/usr/bin/env bash
# snapshot.sh: one Raft snapshot of OpenBao into /home/apps/openbao/snapshots, keeping the newest 14.
#
# A snapshot is the whole store (every secret, policy and login), encrypted with OpenBao's own keys: it is useless
# without two unlock shares, so it may leave the host (ops/openbao/remote snapshot pulls one). Runs daily from cron as
# apps (enable-snapshots.sh), logging to snapshots/snapshot.log. Logs in with the read-only settlx-snapshot AppRole for
# this one read and revokes the token after it. While OpenBao is locked the login fails and no snapshot is taken.
set -euo pipefail
umask 077
D="${SETTLX_BAO_DIR:-/home/apps/openbao}"
addr="${BAO_ADDR:-http://127.0.0.1:8200}"
keep="${SNAPSHOT_KEEP:-14}"
now() { date -u +%FT%TZ; }

login=$(jq -nc --rawfile r "$D/approle-snapshot/role-id" --rawfile s "$D/approle-snapshot/secret-id" \
  '{role_id: ($r | rtrimstr("\n")), secret_id: ($s | rtrimstr("\n"))}')
token=$(curl -sf --max-time 5 -X POST "$addr/v1/auth/approle/login" --data-binary @- <<<"$login" \
  | jq -er '.auth.client_token') || { echo "$(now) no snapshot: login refused (OpenBao locked or down?)" >&2; exit 3; }
revoke() { curl -sf --max-time 5 -X POST -H "X-Vault-Token: $token" "$addr/v1/auth/token/revoke-self" >/dev/null || true; }

mkdir -p "$D/snapshots"
out="$D/snapshots/bao-$(date -u +%Y%m%dT%H%M%SZ).snap"
if ! curl -sf --max-time 300 -H "X-Vault-Token: $token" "$addr/v1/sys/storage/raft/snapshot" -o "$out.part"; then
  revoke; rm -f "$out.part"; echo "$(now) no snapshot: OpenBao refused the read" >&2; exit 4
fi
revoke
# A Raft snapshot is a gzipped tar holding the store (state.bin) and its checksums.
if ! tar -tzf "$out.part" 2>/dev/null | grep -qx 'state.bin'; then
  rm -f "$out.part"; echo "$(now) no snapshot: what OpenBao sent is not a Raft snapshot" >&2; exit 5
fi
mv "$out.part" "$out"
ls -1t "$D"/snapshots/bao-*.snap | tail -n +"$((keep + 1))" | xargs -r rm -f
echo "$(now) $(basename "$out") $(stat -c %s "$out") bytes sha256=$(sha256sum "$out" | cut -d' ' -f1)"
