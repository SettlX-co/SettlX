#!/usr/bin/env bash
# watch.sh: the devnet's key-custody watch (docs/runbooks/key-custody.md). Cron runs it every 5 minutes as apps
# (alerts-setup.sh installs it). It checks that:
#   - OpenBao answers and is unlocked (after a reboot it stays locked until someone runs ops/openbao/remote unseal);
#   - the deal engine's own health check (GET /health on its port, 4000 on the devnet) answers 200;
#   - the newest OpenBao snapshot is less than 26 hours old;
#   - secure.settlx.co still negotiates the hybrid post-quantum TLS key exchange (X25519MLKEM768). It does so through
#     OpenSSL 3.5's default groups, with no nginx setting behind it, so an OpenSSL or config change could drop it
#     silently. TLS_PQ_HOST= (empty) turns the check off.
# It messages Telegram when something goes wrong, again every 6 hours while it stays wrong, and once when it is fixed.
# A message names the problem, never a secret. The bot's token and chat id are in /home/apps/openbao/alert, outside
# OpenBao on purpose: the watch must still speak while OpenBao is locked. A message that fails to go out is tried again
# on the next run.
set -uo pipefail
D="${SETTLX_BAO_DIR:-/home/apps/openbao}"
A="$D/alert"
addr="${BAO_ADDR:-http://127.0.0.1:8200}"
health="${ENGINE_HEALTH_URL:-http://127.0.0.1:4000/health}"  # the engine itself (PORT=4000); 3000 is another service
api="${TELEGRAM_API:-https://api.telegram.org}"
max_age_h="${SNAPSHOT_MAX_AGE_H:-26}"
tls_host="${TLS_PQ_HOST-secure.settlx.co}"
tls_connect="${TLS_PQ_CONNECT:-127.0.0.1:443}"
remind_s=$(( ${REMIND_H:-6} * 3600 ))
host="${WATCH_HOST_LABEL:-$(hostname)}"
now=$(date +%s)
stamp() { date -u +%FT%TZ; }

problems=()
seal=$(curl -s --max-time 5 "$addr/v1/sys/seal-status" 2>/dev/null || true)
case "$(jq -r '.sealed' <<<"$seal" 2>/dev/null)" in
  false) ;;
  true) problems+=("OpenBao is locked: unlock it with ops/openbao/remote unseal") ;;
  *) problems+=("OpenBao does not answer") ;;
esac
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$health" 2>/dev/null || true)
[ "$code" = 200 ] || problems+=("the deal engine's health check answers ${code:-nothing}")
newest=$(ls -1t "$D"/snapshots/bao-*.snap 2>/dev/null | head -1)
if [ -z "$newest" ]; then
  problems+=("there is no OpenBao snapshot")
else
  age_h=$(( (now - $(stat -c %Y "$newest")) / 3600 ))
  [ "$age_h" -lt "$max_age_h" ] || problems+=("the newest OpenBao snapshot is ${age_h} hours old")
fi

if [ -n "$tls_host" ]; then
  # Offer only the hybrid group: a server that no longer accepts it fails the handshake or answers another group.
  group=$(echo | timeout 10 openssl s_client -connect "$tls_connect" -servername "$tls_host" -groups X25519MLKEM768 \
    2>/dev/null | sed -n 's/^Negotiated TLS1.3 group: //p' | head -1)
  [ "$group" != "<NULL>" ] || group=""  # what openssl prints when no TLS 1.3 group was agreed
  [ "$group" = X25519MLKEM768 ] \
    || problems+=("$tls_host no longer negotiates the post-quantum TLS key exchange X25519MLKEM768 (got ${group:-no handshake})")
fi

if [ ${#problems[@]} -gt 0 ]; then sig=$(printf '%s\n' "${problems[@]}" | sha256sum | cut -c1-16); else sig=ok; fi
prev_sig=ok; prev_at=0
[ -s "$A/state" ] && read -r prev_sig prev_at < "$A/state"

if [ "$sig" != "$prev_sig" ]; then
  if [ "$sig" = ok ]; then kind=fixed; else kind=new; fi
elif [ "$sig" != ok ] && [ $((now - prev_at)) -ge "$remind_s" ]; then
  kind=still
else
  exit 0
fi

case "$kind" in
  fixed) text="SettlX $host: all clear. OpenBao is unlocked, the engine is healthy, the snapshot is fresh and TLS is post-quantum." ;;
  new) text="SettlX $host: $(IFS=';'; echo "${problems[*]}" | sed 's/;/; /g')." ;;
  still) text="SettlX $host, still: $(IFS=';'; echo "${problems[*]}" | sed 's/;/; /g')." ;;
esac

notify() {
  [ -s "$A/telegram-token" ] && [ -s "$A/telegram-chat" ] || { echo "$(stamp) not sent (Telegram not set up): $1"; return 1; }
  # The token goes to curl on stdin (-K -), never on its command line, where ps would show it.
  printf 'url = "%s/bot%s/sendMessage"\n' "$api" "$(tr -d '\r\n' < "$A/telegram-token")" \
    | curl -sf --max-time 10 -K - --data-urlencode "chat_id=$(tr -d '\r\n' < "$A/telegram-chat")" \
        --data-urlencode "text=$1" >/dev/null \
    || { echo "$(stamp) not sent (Telegram refused or unreachable): $1"; return 1; }
  echo "$(stamp) sent: $1"
}
mkdir -p "$A"
notify "$text" && echo "$sig $now" > "$A/state"
exit 0
