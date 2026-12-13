#!/usr/bin/env bash
# unseal.sh SHARE_FILE SHARE_FILE
#
# Unlocks OpenBao with two of its three unlock shares, each read from a file (never from the command line, which ps
# and shell history keep). Does nothing when it is already unlocked or not yet initialised.
#
# Production: each share holder enters their own share; no share file ever sits on the server.
# Devnet: the three shares sit in /home/apps/openbao/unseal on the host itself, so this protects nothing there; the
# crontab entry setup-devnet.sh installs runs it after a reboot or a container restart.
set -euo pipefail
addr="${BAO_ADDR:-http://127.0.0.1:8200}"
status=$(curl -s --max-time 5 "$addr/v1/sys/seal-status") || exit 0
[ "$(jq -r '.initialized' <<<"$status")" = true ] || exit 0
[ "$(jq -r '.sealed' <<<"$status")" = true ] || exit 0
for f in "$@"; do
  jq -nc --rawfile k "$f" '{key: ($k | rtrimstr("\n"))}' \
    | curl -sf --max-time 5 -X POST "$addr/v1/sys/unseal" --data-binary @- | jq -r '"sealed=\(.sealed) progress=\(.progress)/\(.t)"'
done
