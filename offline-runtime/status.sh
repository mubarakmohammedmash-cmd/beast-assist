#!/data/data/com.termux/files/usr/bin/bash
# status.sh — one glance: what's up, what's broken, what it said recently.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
[ -f "$HERE/config.env" ] && . "$HERE/config.env"
MODEL="${MODEL:-$HOME/models/model.gguf}"
LLM_PORT="${LLM_PORT:-8080}"
BRAIN_PORT="${BRAIN_PORT:-8077}"
MACRO_PORT="${MACRO_PORT:-8090}"
LOGS="$HERE/logs"

G=$'\033[1;32m'; R=$'\033[1;31m'; Y=$'\033[1;33m'; B=$'\033[1;36m'; N=$'\033[0m'
dot() { # $1 = healthy?
  if [ "$1" = "1" ]; then printf '%s●%s' "$G" "$N"; else printf '%s●%s' "$R" "$N"; fi
}
row() { printf ' %s %-22s %s\n' "$(dot "$2")" "$1" "$3"; }

echo
echo "${B}Beast Assist${N}  $(date '+%a %d %b %H:%M')"
echo

# model process
# Prefer our own pidfile; fall back to a pattern match for adopted processes.
LLM_PID=""
if [ -f "$HERE/run/llama.pid" ]; then
  p=$(cat "$HERE/run/llama.pid" 2>/dev/null)
  kill -0 "${p:-0}" 2>/dev/null && LLM_PID="$p"
fi
[ -z "${LLM_PID:-}" ] && LLM_PID=$(pgrep -f "llama-server.*--port $LLM_PORT" 2>/dev/null | head -1)
if curl -s --max-time 3 "http://127.0.0.1:$LLM_PORT/health" >/dev/null 2>&1; then H=1; S="healthy"; else H=0; S="not answering"; fi
[ -n "${LLM_PID:-}" ] && S="$S (pid $LLM_PID)" || S="$S (no process)"
row "model :$LLM_PORT" "$H" "$S"

# brain
if curl -s --max-time 3 "http://127.0.0.1:$BRAIN_PORT/health" 2>/dev/null | grep -q ok; then H=1; S="healthy"; else H=0; S="not answering"; fi
BP=""
if [ -f "$HERE/run/brain.pid" ]; then
  p=$(cat "$HERE/run/brain.pid" 2>/dev/null)
  kill -0 "${p:-0}" 2>/dev/null && BP="$p"
fi
[ -z "${BP:-}" ] && BP=$(pgrep -f reply_server.py 2>/dev/null | head -1)
[ -n "${BP:-}" ] && S="$S (pid $BP)"
row "auto-reply :$BRAIN_PORT" "$H" "$S"

# supervisor
SP=""
if [ -f "$HERE/run/supervisor.pid" ]; then
  p=$(cat "$HERE/run/supervisor.pid" 2>/dev/null)
  kill -0 "${p:-0}" 2>/dev/null && SP="$p"
fi
[ -z "${SP:-}" ] && SP=$(pgrep -f "start-all.sh --daemon|start-all.sh$" 2>/dev/null | head -1)
row "supervisor" "$([ -n "${SP:-}" ] && echo 1 || echo 0)" "${SP:+pid $SP}${SP:-not running}"

# online sync
SP2=""
if [ -f "$HERE/run/sync.pid" ]; then
  p=$(cat "$HERE/run/sync.pid" 2>/dev/null)
  kill -0 "${p:-0}" 2>/dev/null && SP2="$p"
fi
if [ -n "${SP2:-}" ]; then
  row "online-sync" 1 "pid $SP2"
else
  row "online-sync" 0 "not running"
fi

# macrodroid
if curl -s --max-time 2 "http://127.0.0.1:$MACRO_PORT/" >/dev/null 2>&1; then H=1; S="answering"; else H=0; S="off (see MACROS.md)"; fi
row "MacroDroid :$MACRO_PORT" "$H" "$S"

echo
if [ -f "$MODEL" ]; then
  printf ' model file   %s (%d MB)\n' "$(basename "$MODEL")" "$(( $(wc -c < "$MODEL") / 1024 / 1024 ))"
else
  printf ' %smodel file missing:%s %s\n' "$Y" "$N" "$MODEL"
fi
command -v free >/dev/null 2>&1 && printf ' RAM          %s\n' "$(free -m 2>/dev/null | awk '/^Mem:/{printf "%s MB used / %s MB available", $3, $7}')"
printf ' ctx/threads  %s / %s\n' "${CTX:-4096}" "${THREADS:-4}"

# connectivity + queue
if command -v python >/dev/null 2>&1 && [ -f "$HERE/online-sync.py" ]; then
  echo
  echo "${B}network + queue${N}"
  python "$HERE/online-sync.py" --status 2>/dev/null | sed 's/^/ /'
fi

echo
echo "${B}recent activity${N}"
if [ -f "$LOGS/runtime.log" ]; then tail -4 "$LOGS/runtime.log" | sed 's/^/ /'; else echo " (no runtime log yet)"; fi

if [ -f "${AUTOREPLY_DIR:-../offline-autoreply}/replies.log" ]; then
  echo
  echo "${B}last auto-replies${N}"
  tail -3 "${AUTOREPLY_DIR:-../offline-autoreply}/replies.log" 2>/dev/null | sed 's/^/ /'
fi
echo
echo " start: bash $HERE/start-all.sh    stop: bash $HERE/stop-all.sh"
echo
