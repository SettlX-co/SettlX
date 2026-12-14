#!/usr/bin/env bash
# root-token.sh OUT_FILE [SHARE_FILE SHARE_FILE]   (no share file: one share per line on stdin)
#
# A one-time root token from two unlock shares (OpenBao's generate-root), written to OUT_FILE (mode 600), never
# printed. Use it for the task at hand (adding or changing a secret, a snapshot), then revoke it:
#   curl -s -X POST -H "X-Vault-Token: $(cat OUT_FILE)" http://127.0.0.1:8200/v1/auth/token/revoke-self; shred -u OUT_FILE
# Production: each share holder enters their own share (bao operator generate-root); no share file sits on a server.
set -euo pipefail
umask 077
out="$1"; shift
[ ! -e "$out" ] || { echo "$out exists: not overwriting it"; exit 1; }
addr="${BAO_ADDR:-http://127.0.0.1:8200}"
# A stale attempt would hold the shares entered for it: cancel it first.
curl -sf -X DELETE "$addr/v1/sys/generate-root/attempt" >/dev/null || true
start=$(curl -sf -X PUT "$addr/v1/sys/generate-root/attempt" --data '{}')
nonce=$(jq -r '.nonce' <<<"$start"); otp=$(jq -r '.otp' <<<"$start")
[ -n "$otp" ] && [ "$otp" != null ] || { echo "OpenBao returned no one-time pad"; exit 1; }
enc=""
one() { # one share on stdin
  local r; r=$(jq -Rs --arg n "$nonce" '{key: (. | rtrimstr("\n")), nonce: $n}' \
    | curl -sf -X PUT "$addr/v1/sys/generate-root/update" --data-binary @-)
  if [ "$(jq -r '.complete' <<<"$r")" = true ]; then enc=$(jq -r '.encoded_token' <<<"$r"); fi
}
if [ $# -gt 0 ]; then
  for f in "$@"; do one < "$f"; done
else
  while IFS= read -r k || [ -n "$k" ]; do if [ -n "$k" ]; then one < <(printf '%s' "$k"); fi; done
fi
[ -n "$enc" ] || { curl -sf -X DELETE "$addr/v1/sys/generate-root/attempt" >/dev/null || true; echo "not enough shares"; exit 1; }
# The token is the encoded token XOR the one-time pad.
ENC="$enc" OTP="$otp" node -e '
  const e = Buffer.from(process.env.ENC, "base64"), p = Buffer.from(process.env.OTP);
  if (e.length !== p.length) { console.error("encoded token and pad differ in length"); process.exit(1); }
  process.stdout.write(Buffer.from(e.map((b, i) => b ^ p[i])).toString());' > "$out"
unset enc otp
printf 'header = "X-Vault-Token: %s"\n' "$(cat "$out")" | curl -sf -K - "$addr/v1/auth/token/lookup-self" | jq -r '"root token ready: policies=\(.data.policies|join(",")) in '"$out"'"'
