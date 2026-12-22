#!/usr/bin/env bash
#
# deploy-deal-engine.sh, run whole against a host that is a temporary directory.
#
# `ssh` is a stand-in that runs the remote command here, in bash, with the host's
# tools replaced by stand-ins that write down what they were asked. Nothing
# leaves this machine and no real service is touched: the script is copied into
# a small repository of its own, and PATH holds the stand-ins first.
#
#   bash ops/deploy-deal-engine.test.sh
#
set -uo pipefail
SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy-deal-engine.sh"
failures=0
ok() { echo "  ok   $1"; }
bad() { failures=$((failures + 1)); echo "  FAIL $1"; sed 's/^/         | /' "$W/out" | tail -20; }
check() { local what="$1"; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }

# A repository to deploy from, a host to deploy to, and the stand-ins.
setup() {
  W="$(mktemp -d)"; R="$W/repo"; H="$W/host/settlx"; B="$W/bin"; LOG="$W/calls"
  mkdir -p "$B" "$R/ops" "$R/services/deal-engine/src" "$R/services/deal-engine/drizzle" "$R/services/securex/src" "$R/packages/shared/src" "$R/apps/web"
  cp "$SCRIPT" "$R/ops/"
  echo new > "$R/services/deal-engine/src/server.ts"; echo cfg > "$R/services/deal-engine/drizzle.config.ts"; echo m > "$R/services/deal-engine/drizzle/0001.sql"
  echo s > "$R/services/securex/src/a.ts"; echo s > "$R/packages/shared/src/a.ts"
  for f in package.json pnpm-lock.yaml pnpm-workspace.yaml services/deal-engine/package.json services/securex/package.json packages/shared/package.json apps/web/package.json; do echo "new $f" > "$R/$f"; done
  # The host has no apps/web, and an older everything.
  mkdir -p "$H/services/deal-engine/src" "$H/services/securex/dist" "$H/packages/shared/dist"
  echo old > "$H/services/deal-engine/src/server.ts"; printf 'PORT=4000\nOTHER=1\n' > "$H/services/deal-engine/.env"
  touch "$H/services/securex/dist/index.js" "$H/packages/shared/dist/index.js"
  for f in package.json pnpm-lock.yaml pnpm-workspace.yaml services/deal-engine/package.json services/securex/package.json packages/shared/package.json; do echo "old $f" > "$H/$f"; done
  mkdir -p "$H/node_modules"; modules 5 true
  : > "$LOG"; echo 100 > "$W/pid"
  stub ssh 'shift; exec bash -c "$1"'
  stub sudo 'exec "$@"'
  stub systemctl 'case "$*" in *WorkingDirectory*) echo "$H/services/deal-engine";; *MainPID*) cat "$W/pid";; restart*) echo "restart src=$(cat "$H/services/deal-engine/src/server.ts")" >> "$LOG";; is-active*) echo active;; esac'
  stub journalctl 'echo "Error: Cannot find module @scure/btc-signer"'
  stub corepack 'echo "corepack $* lock=$(cat pnpm-lock.yaml) src=$(cat "$H/services/deal-engine/src/server.ts")" >> "$LOG"; exit "${INSTALL_RC:-0}"'
  stub npx 'case "$*" in *--dry*) echo "is up to date";; *migrate*) echo "migrate src=$(cat src/server.ts)" >> "$LOG"; exit "${MIGRATE_RC:-0}";; *) echo "build $(basename "$PWD")" >> "$LOG"; exit "${BUILD_RC:-0}";; esac'
  stub node 'exit 0'
  stub curl 'case "$*" in *seal-status*) echo "{\"sealed\":${SEALED:-false}}";; *:4000/health*) "$W/health";; *) printf 000;; esac'
  health 'printf 200'
}
# node_modules/.modules.yaml as pnpm 8 and 9 write it.
modules() { printf 'hoistPattern:\n  - "*"\nincluded:\n  dependencies: true\n  devDependencies: %s\n  optionalDependencies: true\ninjectedDeps: {}\nlayoutVersion: %s\n' "$2" "$1" > "$H/node_modules/.modules.yaml"; }
# Nothing on the host is other than it was.
untouched() { [ "$(cat "$H/services/deal-engine/src/server.ts" "$H/pnpm-lock.yaml" "$H/services/deal-engine/package.json" | grep -c '^old')" = 3 ] && [ ! -s "$LOG" ]; }
stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$B/$1"; chmod +x "$B/$1"; }
health() { printf '#!/usr/bin/env bash\n%s\n' "$1" > "$W/health"; chmod +x "$W/health"; }
deploy() { (export PATH="$B:$PATH" W H LOG DEPLOY_HEALTH_SECS="${DEPLOY_HEALTH_SECS:-4}" DEPLOY_STEADY_SECS=1; bash "$R/ops/deploy-deal-engine.sh" test-host "$@") > "$W/out" 2>&1; }
line() { grep -n "$1" "$LOG" | head -1 | cut -d: -f1; }
before() { local a b; a="$(line "$1")"; b="$(line "$2")"; [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]; }
says() { grep -q -- "$1" "$W/out"; }
not() { ! "$@"; }
done_with() { rm -rf "$W"; }

echo "a deploy that goes through"
setup; deploy; rc=$?
check "it ends well" [ "$rc" = 0 ]
check "it installs from the new lockfile, frozen, through corepack, development dependencies included" grep -q "corepack pnpm install --frozen-lockfile --prod=false --filter @settlx/deal-engine... lock=new pnpm-lock.yaml" "$LOG"
check "before a line of the source changes" grep -q "corepack .* src=old" "$LOG"
check "then builds, then migrates, then restarts" eval 'before "^corepack" "^build" && before "^build" "^migrate" && before "^migrate" "^restart"'
check "the engine that starts is the new one, on a migrated database" grep -q "restart src=new" "$LOG"
check "every manifest the host had is the new one" [ "$(cat "$H/services/securex/package.json" "$H/services/deal-engine/package.json" "$H/package.json" "$H/pnpm-workspace.yaml" | grep -c '^new')" = 4 ]
check "a member the host does not have is not created" not test -e "$H/apps/web"
check "the previous lockfile and manifests are kept on the host" eval 'tar xzOf "$H"/deploy-manifests-backup-*.tgz pnpm-lock.yaml | grep -q "^old"'
check "it says which process answered, and where" says "/health answers 200 on port 4000, process 100"
done_with

echo "an install that fails"
setup; INSTALL_RC=1 deploy; rc=$?
check "stops the deploy, saying so" eval '[ "$rc" != 0 ] && says "INSTALL FAILED"'
check "puts the lockfile and the manifests back" [ "$(cat "$H/pnpm-lock.yaml" "$H/services/deal-engine/package.json" | grep -c '^old')" = 2 ]
check "sends no source, migrates nothing, restarts nothing" eval '[ "$(cat "$H/services/deal-engine/src/server.ts")" = old ] && ! grep -qE "^(migrate|restart|build)" "$LOG"'
done_with

echo "a build, or a migration, that fails"
setup; BUILD_RC=1 deploy; rc=$?
check "says the new source is on disk, what a restart would do, and how to put the old one back" eval 'says "THE NEW SOURCE IS ON test-host" && says "old database schema" && says "tar xzf .*deploy-source-backup-"'
check "and that puts it back" eval 'eval "$(grep "rm -rf" "$W/out")" && [ "$(cat "$H/services/deal-engine/src/server.ts")" = old ] && [ -e "$H/services/securex/dist/index.js" ]'
check "a failed build stops the deploy before the migration and the restart" eval '[ "$rc" != 0 ] && says "BUILD FAILED" && ! grep -qE "^(migrate|restart)" "$LOG"'
done_with
setup; MIGRATE_RC=1 deploy; rc=$?
check "says so for a failed migration too" eval 'says "MIGRATION FAILED" && says "THE NEW SOURCE IS ON test-host" && says "tar xzf .*deploy-source-backup-"'
check "a failed migration stops it before the restart" eval '[ "$rc" != 0 ] && grep -q "^migrate" "$LOG" && ! grep -q "^restart" "$LOG"'
done_with

echo "a host it must not touch"
setup; stub tar 'case "$*" in *deploy-source-backup*) exit 1;; *) exec /usr/bin/tar "$@";; esac'; deploy; rc=$?
check "no backup of the source, no source sent" eval '[ "$rc" != 0 ] && says "could not be backed up" && [ "$(cat "$H/services/deal-engine/src/server.ts")" = old ] && ! grep -qE "^(build|migrate|restart)" "$LOG"'
done_with
for was in "4 true" "5 false"; do
  setup; modules $was; deploy; rc=$?
  check "node_modules pnpm would delete and rebuild (layout and development dependencies: $was) is refused, nothing changed" eval '[ "$rc" != 0 ] && says "delete and build again" && untouched'
  done_with
done
setup; rm "$H/node_modules/.modules.yaml"; deploy; rc=$?
check "and one that does not say how it was made" eval '[ "$rc" != 0 ] && says "layout unknown" && untouched'
done_with
setup; echo '{"hoistPattern":["*"],' > "$H/node_modules/.modules.yaml"; printf '  "included": {\n    "dependencies": true,\n    "devDependencies": true,\n    "optionalDependencies": true\n  },\n  "layoutVersion": 5\n}\n' >> "$H/node_modules/.modules.yaml"; deploy; rc=$?
check "the same facts written as JSON are read" [ "$rc" = 0 ]
done_with
setup; printf 'OTHER=1\n' > "$H/services/deal-engine/.env"; deploy; rc=$?
check "no PORT in the engine's settings: refused, nothing changed, and 3000 is not asked" eval '[ "$rc" != 0 ] && says "no PORT in" && untouched'
done_with

echo "an engine that does not come up"
setup; health 'printf 000'; deploy; rc=$?
check "fails the deploy, though systemd says active" [ "$rc" != 0 ]
check "with the journal's last lines, and where the previous source is" eval 'says "DOES NOT ANSWER /health" && says "Cannot find module" && says "deploy-source-backup-"'
check "and does not say it is live" not says "is live at"
done_with

echo "an engine that listens and then exits, over and over"
setup; health 'n=$(cat "$W/pid"); echo $((n + 1)) > "$W/pid"; printf 200'; deploy; rc=$?
check "is not taken for one that is up" eval '[ "$rc" != 0 ] && says "it answered, then stopped or was started again"'
done_with

echo "an engine slow to answer"
setup; health 'n=$(cat "$W/tries" 2>/dev/null || echo 0); echo $((n + 1)) > "$W/tries"; [ "$n" -ge 2 ] && printf 200 || printf 000'; DEPLOY_HEALTH_SECS=30 deploy; rc=$?
check "is waited for" [ "$rc" = 0 ]
done_with

echo "the flags, and a locked OpenBao"
setup; deploy --no-install --no-migrate --no-packages --no-restart; rc=$?
check "send the source and do nothing else" eval '[ "$rc" = 0 ] && [ ! -s "$LOG" ] && [ "$(cat "$H/services/deal-engine/src/server.ts")" = new ] && [ "$(cat "$H/pnpm-lock.yaml")" = "old pnpm-lock.yaml" ]'
done_with
setup; SEALED=true deploy; rc=$?
check "a locked OpenBao refuses the restart" eval '[ "$rc" != 0 ] && says "OpenBao is locked" && ! grep -q "^restart" "$LOG"'
done_with

[ "$failures" = 0 ] && echo "PASS" || { echo "FAIL: $failures check(s)"; exit 1; }
