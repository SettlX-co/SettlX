#!/usr/bin/env bash
# switch-env.sh KEEP_NAME...
#
# Run from services/deal-engine on the host, after migrate-env.mjs. Points the engine at OpenBao and takes the copied
# secrets out of .env:
#   - backs .env up to .env.bak-before-openbao (refuses if that backup exists: it would be overwritten);
#   - removes the line of every name in /home/apps/openbao/migrated-names, except the KEEP_NAMEs (any secret some code
#     still reads straight from the environment: it stays in .env AND in OpenBao until that code reads it through
#     secretOrUndefined; none today);
#   - sets SECRET_PROVIDER=command and SECRET_COMMAND.
# Prints names only. Restart the engine afterwards.
set -euo pipefail
umask 077
D=/home/apps/openbao
[ -f .env ] || { echo "no .env here"; exit 1; }
[ ! -e .env.bak-before-openbao ] || { echo ".env.bak-before-openbao exists: not overwriting it"; exit 1; }
cp -p .env .env.bak-before-openbao
keep=" $* "
drop=()
while read -r n; do [ -n "$n" ] && [[ "$keep" != *" $n "* ]] && drop+=("$n"); done < "$D/migrated-names"
grep -v -E "^[[:space:]]*(export[[:space:]]+)?(SECRET_PROVIDER|SECRET_COMMAND|SECRET_DIR)[[:space:]]*=" .env \
  | { if [ ${#drop[@]} -gt 0 ]; then
        grep -v -E "^[[:space:]]*(export[[:space:]]+)?($(IFS='|'; echo "${drop[*]}"))[[:space:]]*="
      else cat; fi; } > .env.new || true
{ echo; echo '# Platform secrets come from OpenBao (ops/openbao, docs/runbooks/key-custody.md).'
  echo 'SECRET_PROVIDER=command'
  echo "SECRET_COMMAND=\"$D/bin/settlx-secret {name}\""; } >> .env.new
# Every other line survives: the new file has exactly the old one's lines, less those removed, plus the three added.
removed=$(( $(wc -l < .env) - $(grep -v -E "^[[:space:]]*(export[[:space:]]+)?(SECRET_PROVIDER|SECRET_COMMAND|SECRET_DIR)[[:space:]]*=" .env | wc -l) ))
for n in "${drop[@]}"; do removed=$(( removed + $(grep -c -E "^[[:space:]]*(export[[:space:]]+)?$n[[:space:]]*=" .env) )); done
[ "$(wc -l < .env.new)" -eq $(( $(wc -l < .env) - removed + 4 )) ] || { rm -f .env.new; echo "line count off: .env left as it was"; exit 1; }
chmod --reference=.env .env.new
mv .env.new .env
echo "removed from .env: ${drop[*]:-none}"
echo "kept in .env: ${*:-none}"
for n in "${drop[@]}"; do grep -q -E "^[[:space:]]*(export[[:space:]]+)?$n[[:space:]]*=" .env && { echo "$n still in .env"; exit 1; }; done
echo ".env now: SECRET_PROVIDER=$(grep -c '^SECRET_PROVIDER=command$' .env) line(s), backup .env.bak-before-openbao"
