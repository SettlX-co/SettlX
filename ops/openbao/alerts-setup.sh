#!/usr/bin/env bash
# alerts-setup.sh [CHAT_ID]   (the Telegram bot's token on stdin)
#
# Connects the key-custody watch (watch.sh) to Telegram, as apps on the devnet host. Writes the token and the chat id
# to /home/apps/openbao/alert (mode 600), sends a test message and installs the 5-minute cron entry. With no CHAT_ID it
# takes the chat of the newest message the bot has received, so send the bot any message first. Prints no token.
# From the operator's machine: ops/openbao/remote alerts HOST TOKEN_FILE [CHAT_ID].
set -euo pipefail
umask 077
D="${SETTLX_BAO_DIR:-/home/apps/openbao}"
A="$D/alert"
api="${TELEGRAM_API:-https://api.telegram.org}"
token=$(head -n1 | tr -d '\r\n')
[[ "$token" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || { echo "that is not a Telegram bot token (digits:letters)"; exit 1; }
call() { # call METHOD [curl args]: the token reaches curl on stdin, never on its command line
  local m="$1"; shift
  printf 'url = "%s/bot%s/%s"\n' "$api" "$token" "$m" | curl -sf --max-time 10 -K - "$@"
}
name=$(call getMe | jq -er '.result.username') || { echo "Telegram refused the token"; exit 1; }
chat="${1:-}"
if [ -z "$chat" ]; then
  chat=$(call getUpdates | jq -r '[.result[] | (.message // .channel_post // .my_chat_member) | .chat.id] | last // empty')
  [ -n "$chat" ] || { echo "@$name has received no message yet: send it one from your Telegram, then run this again"; exit 1; }
fi
[[ "$chat" =~ ^-?[0-9]+$ ]] || { echo "the chat id must be a number"; exit 1; }
call sendMessage --data-urlencode "chat_id=$chat" \
  --data-urlencode "text=SettlX $(hostname): key-custody alerts are connected. You will hear here when OpenBao is locked, the engine is down or the backup is late." >/dev/null \
  || { echo "@$name could not write to chat $chat"; exit 1; }
mkdir -p "$A"
printf '%s\n' "$token" > "$A/telegram-token"
printf '%s\n' "$chat" > "$A/telegram-chat"
unset token
line="*/5 * * * * $D/bin/watch.sh >> $A/watch.log 2>&1"
{ crontab -l 2>/dev/null | grep -v 'openbao/bin/watch.sh' || true; echo "$line"; } | crontab -
echo "@$name writes to chat $chat; test message sent. cron: $line"
