#!/data/data/com.termux/files/usr/bin/bash
# start-web.sh — one command to run Beast Assist's web UI on THIS device.
#
#   bash start-web.sh                 # http://localhost:8000
#   PORT=9000 bash start-web.sh
#   MODEL=~/models/model.gguf bash start-web.sh
#
# On a phone: open http://localhost:8000 in Chrome/Safari. No token, no laptop,
# no internet. On a laptop: same, and your LAN can reach it too.
#
# It will start llama-server for you if it can find a model and nothing is
# already answering on port 8080. If there's no model, the UI still works —
# reminders, notes, timers, email queue, links — only questions need the LLM.

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
PORT="${PORT:-8000}"
LLM_PORT="${LLM_PORT:-8080}"

C_INF=$'\033[1;36m'; C_OK=$'\033[1;32m'; C_WARN=$'\033[1;33m'; C_OFF=$'\033[0m'
say()  { printf '%s==>%s %s\n' "$C_INF" "$C_OFF" "$*"; }
ok()   { printf '%s ✓ %s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%swarn%s %s\n' "$C_WARN" "$C_OFF" "$*"; }

PY=""
for c in python3 python; do command -v "$c" >/dev/null 2>&1 && { PY="$c"; break; }; done
[ -n "$PY" ] || { echo "Python missing. In Termux: pkg install python"; exit 1; }

# ── find a model ─────────────────────────────────────────────────────────────
MODEL="${MODEL:-}"
if [ -z "$MODEL" ] && [ -f "$ROOT/offline-runtime/config.env" ]; then
  # shellcheck source=/dev/null
  . "$ROOT/offline-runtime/config.env" 2>/dev/null || true
  MODEL="${MODEL:-}"
fi
[ -z "$MODEL" ] && [ -f "$HOME/models/model.gguf" ] && MODEL="$HOME/models/model.gguf"

# ── start the model if we can ────────────────────────────────────────────────
if curl -s --max-time 2 "http://127.0.0.1:$LLM_PORT/health" >/dev/null 2>&1; then
  ok "a model is already answering on :$LLM_PORT"
elif [ -n "$MODEL" ] && [ -f "$MODEL" ] && command -v llama-server >/dev/null 2>&1; then
  say "starting llama-server with $(basename "$MODEL") — this takes a few seconds"
  mkdir -p "$HERE/logs"
  nohup llama-server -m "$MODEL" -c "${CTX:-4096}" -t "${THREADS:-4}" \
    --host 127.0.0.1 --port "$LLM_PORT" --no-webui \
    >>"$HERE/logs/llama.log" 2>&1 &
  echo $! > "$HERE/llama-web.pid"
  for i in $(seq 1 60); do
    curl -s --max-time 2 "http://127.0.0.1:$LLM_PORT/health" >/dev/null 2>&1 && { ok "model ready (${i}s)"; break; }
    [ "$i" = "60" ] && warn "model did not come up — see $HERE/logs/llama.log"
    sleep 1
  done
else
  warn "no model found — chat will be disabled, everything else works"
  [ -n "$MODEL" ] && warn "  looked for: $MODEL"
fi

# ── where can you reach it from? ─────────────────────────────────────────────
LAN_IP=""
if command -v ip >/dev/null 2>&1; then
  LAN_IP=$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')
fi

echo
say "Beast Assist web UI starting"
echo "    on this device :  http://localhost:$PORT"
[ -n "$LAN_IP" ] && echo "    from your LAN  :  http://$LAN_IP:$PORT"
echo "    stop with Ctrl-C"
echo

cd "$HERE" && PORT="$PORT" MODEL_URL="http://127.0.0.1:$LLM_PORT/v1" exec "$PY" webui.py
