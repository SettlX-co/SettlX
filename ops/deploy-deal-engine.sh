#!/usr/bin/env bash
#
# Deploy deal-engine to wherever the service actually runs.
#
# ## Why this script exists
#
# It replaces a hand-typed `tar czf - src | ssh host "cd <path> && tar xzf -"`,
# and the path in that command went stale. The deployment moved from
# /home/usecert/settlx to /home/apps/settlx and nobody noticed, so a month of
# deploys landed in a directory the service no longer read. The running tree
# ended up carrying September's authentication work and missing October's
# vault fix — a mixture that looks completely normal from the outside, and
# that left the platform able to reconstruct any user's vault long after the
# fix was written.
#
# So this script does not know the path. It ASKS SYSTEMD, which is the only
# thing that cannot be wrong about where the service runs:
#
#   systemctl show <unit> -p WorkingDirectory
#
# Move the deployment again and this keeps working. Hardcode the path back in
# and you have rebuilt the bug.
#
# ## It deploys migrations too
#
# The same hand-typed command sent `src` and nothing else, so `drizzle/` never
# travelled. A migration written locally could not reach the database, and
# `drizzle-kit migrate` on the host had no file to apply — the table simply
# did not exist, and the first code path to touch it failed at runtime with a
# missing relation. Schema and the code that reads it move together or they
# drift, so both are in one transfer here.
#
# ## And the workspace packages the service imports
#
# deal-engine runs from TypeScript source under tsx, so sending `src` updates
# it. Its two workspace dependencies do not work that way: `@settlx/shared`
# and `@settlx/securex` both declare `main: ./dist/index.js`, so the running
# service imports their BUILT output and never looks at their sources. Sending
# deal-engine alone therefore deploys a service whose own code is current and
# whose libraries are whatever was last built on the host — a split that
# produces no error anywhere, because both halves are perfectly valid code.
#
# So they are sent and rebuilt here, before the restart. Their location is
# derived from the service's own directory rather than written down: the
# repo root is two levels up from services/deal-engine, which is a fact about
# the workspace layout rather than about this host.
#
# ## And what they are installed from
#
# Source that imports a package the host does not have starts with "module not
# found", and only then: the first deploy of the Bitcoin rail would have been
# one (modes.ts imports @scure/btc-signer). So the lockfile and the workspace's
# manifests are sent too, first of all, and installed from as they are
# (--frozen-lockfile), before a line of the source changes: an install that
# fails puts the old manifests back and leaves the host as it was. pnpm is the
# one the root package.json names, through corepack: the host's own is version
# 8, and refuses this lockfile.
#
# ## The order, and what counts as up
#
#   dependencies, source, packages, migrations, restart, health
#
# Migrations are applied before the new engine starts, never after. Up is not
# "active": a process that exits a second after it starts was active too. It is
# GET /health answering 200, and still answering, from the same process, a few
# seconds later. Otherwise this fails, with the journal's last lines.
#
# Its logic is tested without a host by ops/deploy-deal-engine.test.sh.
#
# Usage:
#   ops/deploy-deal-engine.sh [ssh-host] [--no-migrate] [--no-restart] [--no-packages] [--no-install]
#
set -euo pipefail

# $1 is the host ONLY when it is not a flag. Without this, running
# `deploy --no-migrate` makes "--no-migrate" the hostname and ssh is handed
# a flag where a destination belongs.
HOST="usecert-vps"
case "${1:-}" in "" | --*) ;; *) HOST="$1" ;; esac
UNIT="settlx-deal-engine"
MIGRATE=1
RESTART=1
PACKAGES=1
INSTALL=1
for arg in "$@"; do
  case "$arg" in
    --no-migrate) MIGRATE=0 ;;
    --no-restart) RESTART=0 ;;
    --no-packages) PACKAGES=0 ;;
    --no-install) INSTALL=0 ;;
  esac
done

# The workspace packages deal-engine imports as built output, as
# "<path from repo root>:<name to print>". Add one here when deal-engine
# gains a workspace dependency that ships a dist.
WORKSPACE_PACKAGES="packages/shared:@settlx/shared services/securex:@settlx/securex"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$here/services/deal-engine"

# How long the engine may take to answer after a restart, and how long it must then keep answering.
HEALTH_SECS="${DEPLOY_HEALTH_SECS:-120}"
STEADY_SECS="${DEPLOY_STEADY_SECS:-10}"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

# --- where does it actually run? ---------------------------------------------
say "asking $HOST where $UNIT runs"
TARGET="$(ssh "$HOST" "systemctl show $UNIT -p WorkingDirectory --value" | tr -d '\r')"
if [ -z "$TARGET" ] || [ "$TARGET" = "/" ]; then
  echo "could not read WorkingDirectory for $UNIT — is the unit installed?" >&2
  exit 1
fi
if ! ssh "$HOST" "test -d '$TARGET'"; then
  echo "$UNIT names $TARGET but it does not exist on $HOST" >&2
  exit 1
fi
echo "  $TARGET"

# services/deal-engine -> the workspace root. Derived, not written down, for
# the same reason TARGET is asked of systemd: a path in this file goes stale
# the moment the deployment moves, and nothing says so.
ROOT="$(dirname "$(dirname "$TARGET")")"
if ! ssh "$HOST" "test -f '$ROOT/pnpm-workspace.yaml'"; then
  echo "expected a pnpm workspace at $ROOT (two levels above $TARGET) and found none." >&2
  echo "if the layout has changed, this script's assumption about where the" >&2
  echo "workspace packages live has changed with it." >&2
  exit 1
fi
echo "  workspace root $ROOT"

# The port the engine listens on, from its own settings: asked for before anything moves, since a deploy that cannot be
# checked must not start. Never a default: 3000 is the engine's, and may be another service's on this host.
PORT=""
if [ "$RESTART" = 1 ]; then
  PORT="$(ssh "$HOST" "sed -n 's/^PORT=//p' '$TARGET/.env' 2>/dev/null | tail -1" | tr -d '"\r '"'")"
  case "$PORT" in
    "" | *[!0-9]*) echo "no PORT in $TARGET/.env on $HOST: the new engine's /health could not be asked. Nothing was changed." >&2; exit 1 ;;
  esac
fi

# --- what is about to change -------------------------------------------------
# Printed before anything moves. A deploy you cannot describe afterwards is
# one you cannot roll back either.
REV="$(git rev-parse --short HEAD 2>/dev/null || echo 'not-a-repo')"
DIRTY="$(git status --porcelain -- . 2>/dev/null | head -1 || true)"
say "deploying $REV${DIRTY:+ (WITH UNCOMMITTED CHANGES)}"

STAMP="$(date +%s)"

# --- the dependencies: lockfile and manifests, backed up, sent, installed ------
# First, while the source on the host is still the one that runs: more packages than it needs do it no harm, and a
# failed install leaves nothing changed but them, and they are put back.
if [ "$INSTALL" = 1 ]; then
  say "sending the lockfile and manifests, and installing from them"
  # pnpm deletes node_modules and builds it again when it was made with another layout, or without the development
  # dependencies: under a running engine, and leaving none if the registry then fails. Read as pnpm writes it (YAML, or JSON).
  modules="$(ssh "$HOST" "cat '$ROOT/node_modules/.modules.yaml' 2>/dev/null" | tr -d '\r"' || true)"
  layout="$(printf '%s\n' "$modules" | sed -n 's/^ *layoutVersion: *\([0-9]*\).*/\1/p' | head -1)"
  included=1
  for kind in dependencies devDependencies optionalDependencies; do
    printf '%s\n' "$modules" | sed -n '/^ *included:/,/^ *[a-zA-Z]*Version:/p' | grep -Eq "^ *$kind: *true" || included=0
  done
  if [ "$layout" != 5 ] || [ "$included" != 1 ]; then
    echo "  REFUSED: node_modules on $HOST (layout ${layout:-unknown}, not every kind of dependency installed: $([ "$included" = 1 ] && echo no || echo yes)) is one pnpm would" >&2
    echo "  delete and build again while the engine runs from it. Stop the engine and install by hand in $ROOT:" >&2
    echo "    corepack pnpm install --frozen-lockfile --prod=false" >&2
    echo "  then deploy again. Nothing was changed." >&2
    exit 1
  fi
  # The workspace members the host has: a manifest for one it does not would make pnpm install that one too.
  members="$(cd "$here" && ls -d apps/*/package.json packages/*/package.json services/*/package.json 2>/dev/null | sed 's#/package.json$##' | tr '\n' ' ')"
  present="$(ssh "$HOST" "cd '$ROOT' && for d in $members; do if [ -f \"\$d/package.json\" ]; then echo \"\$d\"; fi; done" | tr -d '\r')"
  manifests="package.json pnpm-lock.yaml pnpm-workspace.yaml"
  for d in $present; do manifests="$manifests $d/package.json"; done
  BACKUP="$ROOT/deploy-manifests-backup-$STAMP.tgz"
  # Not "|| true": without this copy a failed install could not be undone.
  ssh "$HOST" "cd '$ROOT' && tar czf '$BACKUP' $manifests"
  # shellcheck disable=SC2086  # a list of paths this repository names, without spaces
  tar czf - -C "$here" $manifests | ssh "$HOST" "cd '$ROOT' && tar xzf -"
  # --prod=false: the engine runs under tsx and migrates with drizzle-kit, both development dependencies.
  if ssh "$HOST" "set -o pipefail; cd '$ROOT' && corepack pnpm install --frozen-lockfile --prod=false --filter '@settlx/deal-engine...' 2>&1 | tail -15"; then
    echo "  installed ($(echo "$manifests" | wc -w | tr -d ' ') files; the previous ones are in $BACKUP)"
  else
    echo "  INSTALL FAILED on $HOST: putting the previous lockfile and manifests back; no source was sent, the old engine still runs" >&2
    ssh "$HOST" "cd '$ROOT' && tar xzf '$BACKUP'" || echo "  and they could NOT be put back: unpack $BACKUP in $ROOT by hand" >&2
    exit 1
  fi
fi

# --- back up, then send src, drizzle and drizzle-kit's config together --------
# drizzle.config.ts reads DATABASE_URL through the secret provider: a host left on an older copy migrates against
# the built-in local default and fails authentication.
# The packages go in the backup with their builds: the engine imports those. No backup, no deploy.
ENGINE="${TARGET#"$ROOT"/}"
SRC_BACKUP="$ROOT/deploy-source-backup-$STAMP.tgz"
saved="$ENGINE/src $ENGINE/drizzle $ENGINE/drizzle.config.ts"
for entry in $WORKSPACE_PACKAGES; do saved="$saved ${entry%%:*}/src ${entry%%:*}/dist"; done
if ! ssh "$HOST" "cd '$ROOT' && test -d '$ENGINE/src' && tar czf '$SRC_BACKUP' \$(ls -d $saved 2>/dev/null)"; then
  echo "the source on $HOST could not be backed up to $SRC_BACKUP: no source was sent" >&2
  exit 1
fi
# What to do when the deploy stops past this point: the source on disk is not the one that runs.
stranded() {
  echo "  THE NEW SOURCE IS ON $HOST AND THE OLD ENGINE STILL RUNS. If it restarts now, by itself or with the host, the new" >&2
  echo "  source starts on what this deploy did not finish${1:+: $1}. Fix it and deploy again, or put the old one back, on the host:" >&2
  echo "    cd '$ROOT' && rm -rf '$ENGINE/src' && tar xzf '$SRC_BACKUP'" >&2
}
tar czf - src drizzle drizzle.config.ts | ssh "$HOST" "cd '$TARGET' && tar xzf -" || { stranded; exit 1; }
echo "  sent src/, drizzle/ and drizzle.config.ts (the previous source is in $SRC_BACKUP)"

# --- the workspace packages, sent and REBUILT ---------------------------------
# Rebuilt, not merely sent: the service imports their dist. A package whose
# src is current and whose dist is not is the exact failure this is here to
# prevent, and it is invisible — the old build runs perfectly.
if [ "$PACKAGES" = 1 ]; then
  say "sending and rebuilding the workspace packages"
  for entry in $WORKSPACE_PACKAGES; do
    rel="${entry%%:*}"
    name="${entry##*:}"
    if [ ! -d "$here/$rel/src" ]; then
      echo "  $name: no src at $here/$rel — skipped" >&2
      continue
    fi
    tar czf - -C "$here/$rel" src | ssh "$HOST" "cd '$ROOT/$rel' && tar xzf -" || { stranded "$name was not sent"; exit 1; }
    # pipefail: tsc's exit status, not tail's, or a failed build would pass for a good one.
    if ssh "$HOST" "set -o pipefail; cd '$ROOT/$rel' && npx tsc -b 2>&1 | tail -5"; then
      echo "  $name: sent and built"
    else
      echo "  $name: BUILD FAILED on $HOST" >&2
      stranded "the old build of $name, and the old database schema"
      exit 1
    fi
  done
fi

# --- migrate -----------------------------------------------------------------
# Before the restart, deliberately. New code against an old schema fails on
# whichever request reaches the missing column first; old code against a new
# schema is the ordinary, survivable direction.
if [ "$MIGRATE" = 1 ]; then
  say "applying migrations"
  # pipefail: drizzle-kit's exit status, not tail's, so a failed migration stops the deploy before the restart.
  ssh "$HOST" "set -o pipefail; cd '$TARGET' && npx dotenv -e .env -- npx drizzle-kit migrate 2>&1 | tail -15" || {
    echo "  MIGRATION FAILED on $HOST. All of a run's migrations are one transaction: none of them is applied" >&2
    stranded "the old database schema"
    exit 1
  }
fi

# --- restart and prove it came back ------------------------------------------
if [ "$RESTART" = 1 ]; then
  # The engine reads its secrets at boot. With OpenBao locked (after a reboot: no share sits on the host) it would
  # start without them and stop, so refuse here instead. No OpenBao on the host: nothing to check.
  ssh "$HOST" 'st=$(curl -s --max-time 3 http://127.0.0.1:8200/v1/sys/seal-status) || exit 0
    case "$st" in *'"'"'"sealed":true'"'"'*) echo "OpenBao is locked: unlock it first (ops/openbao/remote unseal), then rerun"; exit 1;; esac' \
    || { echo "  not restarted" >&2; stranded; exit 1; }
  say "restarting $UNIT"
  ssh "$HOST" "sudo systemctl restart $UNIT"
  # Asked on the host: 200, then 200 again from the same process once it has had time to fail. The
  # engine refuses some settings only after it listens, and systemd starts it again: "active" says nothing of that.
  if ssh "$HOST" "pid() { systemctl show $UNIT -p MainPID --value; }
    up() { [ \"\$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:$PORT/health)\" = 200 ]; }
    end=\$(( \$(date +%s) + $HEALTH_SECS ))
    while [ \$(date +%s) -lt \$end ]; do
      if up; then
        was=\$(pid); sleep $STEADY_SECS
        if up && [ \"\$(pid)\" = \"\$was\" ]; then echo \"  /health answers 200 on port $PORT, process \$was\"; exit 0; fi
        echo '  it answered, then stopped or was started again'
      fi
      sleep 1
    done
    exit 1"; then
    :
  else
    echo "  $UNIT DOES NOT ANSWER /health after ${HEALTH_SECS}s: the deploy failed. Its last log lines:" >&2
    ssh "$HOST" "systemctl is-active $UNIT; journalctl -u $UNIT -n 40 --no-pager" >&2 || true
    echo "  the previous source is in $SRC_BACKUP. Before going back to an engine without the" >&2
    echo "  Bitcoin rail, read docs/runbooks/bitcoin-rail.md: once a BTC deal exists, that loses money." >&2
    exit 1
  fi
fi

# --- say what is now there ---------------------------------------------------
# The check that would have caught the original bug: compare what is deployed
# against what was just sent, rather than trusting that the copy went where it
# was meant to.
# --- the one dependency this script cannot deploy -----------------------------
#
# @securex/core is a `link:` dependency on the private blockchain repo, which
# is a different repository and is not deployed from here. On this host it is
# reached through a path next to the SettlX checkout.
#
# It is checked because it has already failed exactly the way the deploy path
# did: the link pointed into /home/usecert, the deployment moved to /home/apps,
# and the target stopped existing. Nothing said so. The service started
# perfectly and vault creation and recovery failed at runtime, because that is
# the first thing that imports it. Checking it on every deploy turns a silent
# break into a line of output.
#
# To refresh it, from the chain repo:
#   (cd packages/core && npx tsc -b .) \
#     && tar czf - -C packages/core package.json dist \
#        | ssh <host> "cd '<root>/../private blockchain/packages/core' && tar xzf -"
#   ssh <host> "cd '<root>/../private blockchain/packages/core' && npm install --omit=dev"
say "checking the linked chain package"
if ssh "$HOST" "cd '$TARGET' && node -e \"require('@securex/core')\" 2>/dev/null"; then
  echo "  @securex/core resolves and loads"
else
  echo "  WARNING: @securex/core does not load on $HOST." >&2
  echo "  The service will start and vault creation and recovery will fail at" >&2
  echo "  runtime. See the note above this check for how to refresh it." >&2
fi

say "verifying"
# sha1sum on BOTH sides. The first version used `git hash-object` locally and
# fell back to sha1sum remotely, where there is no repo -- git prepends a blob
# header and normalises line endings, so it reported a mismatch on every
# deploy, including correct ones. A check that cries wolf gets deleted, which
# would put the original bug straight back.
LOCAL_SUM="$(sha1sum src/server.ts | cut -d' ' -f1)"
REMOTE_SUM="$(ssh "$HOST" "cd '$TARGET' && sha1sum src/server.ts | cut -d' ' -f1" | tr -d '
')"
if [ "$LOCAL_SUM" = "$REMOTE_SUM" ]; then
  echo "  server.ts on $HOST matches the local copy"

  # For the packages, matching sources are not the question — the service
  # reads dist. So the check is whether the build is current, and the
  # compiler is asked rather than guessed at.
  #
  # The first version compared every source's mtime against dist/index.js,
  # and it cried STALE on a correct deploy: incremental `tsc` does not rewrite
  # an output whose content did not change, so changing only strkey.ts leaves
  # index.js with its old timestamp while strkey.js carries the new code. A
  # check that fails on correct deploys gets deleted, and then the real
  # failure it was for -- sources sent, build never run -- goes unannounced.
  # `tsc -b --dry` answers from the same build graph the build used.
  if [ "$PACKAGES" = 1 ]; then
    for entry in $WORKSPACE_PACKAGES; do
      rel="${entry%%:*}"; name="${entry##*:}"
      dry="$(ssh "$HOST" "cd '$ROOT/$rel' 2>/dev/null && test -f dist/index.js && npx tsc -b --dry 2>&1 || echo NODIST" | tr -d '\r')"
      if printf '%s' "$dry" | grep -q 'NODIST'; then
        echo "  $name: no dist/index.js — the service cannot import it" >&2; exit 1
      elif printf '%s' "$dry" | grep -q 'is up to date'; then
        echo "  $name: build is current (tsc -b --dry)"
      else
        echo "  $name: BUILD IS NOT CURRENT — the service is running an older build" >&2
        printf '%s\n' "$dry" | head -3 | sed 's/^/      /' >&2
        exit 1
      fi
    done
  fi
else
  echo "  WARNING: server.ts differs between here and $TARGET" >&2
  echo "    local  $LOCAL_SUM" >&2
  echo "    remote $REMOTE_SUM" >&2
  exit 1
fi

say "done — $REV is live at $TARGET"
