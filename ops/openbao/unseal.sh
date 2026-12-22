#!/usr/bin/env bash
# unseal.sh [SHARE_FILE...]
#
# Unlocks OpenBao with two of its three unlock shares, read from files or, with no argument, one per line on stdin
# (never from the command line, which ps and shell history keep). Does nothing when it is already unlocked or not yet
# initialised. From the operator's machine, `ops/openbao/remote unseal HOST SHARE SHARE` sends the shares over ssh on
# stdin, so no share is written on the server.
#
# No share sits on the server, on the devnet as in production: after a reboot or a container restart OpenBao stays
# locked until someone unlocks it.
set -euo pipefail
addr="${BAO_ADDR:-http://127.0.0.1:8200}"
status=$(curl -s --max-time 5 "$addr/v1/sys/seal-status") || exit 0
[ "$(jq -r '.initialized' <<<"$status")" = true ] || exit 0
[ "$(jq -r '.sealed' <<<"$status")" = true ] || exit 0
send() { # one share on stdin; printf is a builtin, so the share never shows in ps
  jq -Rs '{key: (. | rtrimstr("\n"))}' \
    | curl -sf --max-time 5 -X POST "$addr/v1/sys/unseal" --data-binary @- | jq -r '"sealed=\(.sealed) progress=\(.progress)/\(.t)"'
}
if [ $# -gt 0 ]; then
  for f in "$@"; do send < "$f"; done
else
  while IFS= read -r k || [ -n "$k" ]; do if [ -n "$k" ]; then send < <(printf '%s' "$k"); fi; done
fi
