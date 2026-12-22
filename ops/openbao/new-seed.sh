#!/usr/bin/env bash
# new-seed.sh ROOT_TOKEN_FILE NAME
#
# Generates a 32-byte seed (0x hex, from /dev/urandom) on the host and writes it to OpenBao as secret/settlx/NAME,
# field "value". It is never printed, never in a command line and never written to disk outside OpenBao. Refuses when
# NAME already holds a value: replacing a seed strands everything sealed or signed under the old one (for
# VAULT_HOLDER_PLATFORM_KEM_SEED, the platform layer of every vault's recovery share).
# Run by `ops/openbao/remote new-seed`, which installs this script, makes the root token and revokes it after.
set -euo pipefail
umask 077
tok="${1:?ROOT_TOKEN_FILE}"; name="${2:?NAME}"
[[ "$name" =~ ^[A-Z][A-Z0-9_]{0,63}$ ]] || { echo "bad secret name $name"; exit 2; }
[ -s "$tok" ] || { echo "no root token in $tok"; exit 1; }
addr="${BAO_ADDR:-http://127.0.0.1:8200}"
hdr() { printf 'header = "X-Vault-Token: %s"\n' "$(cat "$tok")"; }
code=$(hdr | curl -s -o /dev/null -w '%{http_code}' -K - "$addr/v1/secret/data/settlx/$name")
case "$code" in
  200) echo "secret/settlx/$name already holds a value: not replacing it"; exit 1 ;;
  404) ;;
  *) echo "could not check secret/settlx/$name (HTTP $code)"; exit 1 ;;
esac
# The seed goes from /dev/urandom through a pipe into the request body: never in an argument list (ps) or a variable
# exported to a child. cas=0: OpenBao refuses the write if NAME appeared meanwhile.
body=$(head -c 32 /dev/urandom | od -An -tx1 -v | tr -d ' \n' | jq -Rc '{data: {value: ("0x" + .)}, options: {cas: 0}}')
printf '%s' "$body" | jq -e '.data.value | test("^0x[0-9a-f]{64}$")' >/dev/null || { echo "seed generation failed"; exit 1; }
code=$(hdr | curl -s -o /dev/null -w '%{http_code}' -K - -X POST "$addr/v1/secret/data/settlx/$name" \
  --data-binary @<(printf '%s' "$body"))
unset body
[ "$code" = 200 ] || { echo "writing secret/settlx/$name failed (HTTP $code)"; exit 1; }
echo "secret/settlx/$name: a new 32-byte seed is in OpenBao (not shown)"
