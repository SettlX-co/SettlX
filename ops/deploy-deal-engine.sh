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
# Usage:
#   ops/deploy-deal-engine.sh [ssh-host] [--no-migrate] [--no-restart]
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
for arg in "$@"; do
  case "$arg" in
    --no-migrate) MIGRATE=0 ;;
    --no-restart) RESTART=0 ;;
  esac
done

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$here/services/deal-engine"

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

# --- what is about to change -------------------------------------------------
# Printed before anything moves. A deploy you cannot describe afterwards is
# one you cannot roll back either.
REV="$(git rev-parse --short HEAD 2>/dev/null || echo 'not-a-repo')"
DIRTY="$(git status --porcelain -- . 2>/dev/null | head -1)"
say "deploying $REV${DIRTY:+ (WITH UNCOMMITTED CHANGES)}"

# --- back up, then send src and drizzle together -----------------------------
STAMP="$(date +%s)"
ssh "$HOST" "cp -r '$TARGET/src' '$TARGET/../deal-engine-src-backup-$STAMP' 2>/dev/null || true"
tar czf - src drizzle | ssh "$HOST" "cd '$TARGET' && tar xzf -"
echo "  sent src/ and drizzle/ (previous src backed up as deal-engine-src-backup-$STAMP)"

# --- migrate -----------------------------------------------------------------
# Before the restart, deliberately. New code against an old schema fails on
# whichever request reaches the missing column first; old code against a new
# schema is the ordinary, survivable direction.
if [ "$MIGRATE" = 1 ]; then
  say "applying migrations"
  ssh "$HOST" "cd '$TARGET' && npx dotenv -e .env -- npx drizzle-kit migrate 2>&1 | tail -2"
fi

# --- restart and prove it came back ------------------------------------------
if [ "$RESTART" = 1 ]; then
  say "restarting $UNIT"
  ssh "$HOST" "sudo systemctl restart $UNIT"
  sleep 4
  STATE="$(ssh "$HOST" "systemctl is-active $UNIT" | tr -d '\r')"
  echo "  $STATE"
  if [ "$STATE" != "active" ]; then
    echo "service did not come back — last log lines:" >&2
    ssh "$HOST" "journalctl -u $UNIT -n 15 --no-pager | tail -15" >&2
    exit 1
  fi
fi

# --- say what is now there ---------------------------------------------------
# The check that would have caught the original bug: compare what is deployed
# against what was just sent, rather than trusting that the copy went where it
# was meant to.
say "verifying"
# sha1sum on BOTH sides. The first version used `git hash-object` locally and
# fell back to sha1sum remotely, where there is no repo -- git prepends a blob
# header and normalises line endings, so it reported a mismatch on every
# deploy, including correct ones. A check that cries wolf gets deleted, which
# would put the original bug straight back.
LOCAL_SUM="$(sha1sum src/server.ts | cut -d' ' -f1)"
REMOTE_SUM="$(ssh "$HOST" "cd '$TARGET' && sha1sum src/server.ts | cut -d' ' -f1" | tr -d '')"
if [ "$LOCAL_SUM" = "$REMOTE_SUM" ]; then
  echo "  server.ts on $HOST matches the local copy"
else
  echo "  WARNING: server.ts differs between here and $TARGET" >&2
  echo "    local  $LOCAL_SUM" >&2
  echo "    remote $REMOTE_SUM" >&2
  exit 1
fi

say "done — $REV is live at $TARGET"
