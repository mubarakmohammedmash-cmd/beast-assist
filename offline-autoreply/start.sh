#!/data/data/com.termux/files/usr/bin/bash
# start.sh — boot the whole offline auto-reply stack inside Termux.
#
#   bash start.sh              # normal start
#   MODEL=~/models/qwen3b.gguf bash start.sh
#
# Stops cleanly on Ctrl-C. Safe to re-run: kills the old processes first.

set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
MODEL="${MODEL:-$HOME/models/model.gguf}"
CTX="${CTX:-4096}"
THREADS="${THREADS:-4}"
LLM_PORT="${LLM_PORT:-8080}"
BRAIN_PORT="${BRAIN_PORT:-8077}"

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
bad() { printf '\033[1;31m!!!\033[0m %s\n' "$*"; }

[ -f "$MODEL" ] || { bad "Model not found: $MODEL"; bad "Set it with: MODEL=~/models/yourmodel.gguf bash start.sh"; exit 1; }
command -v llama-server >/dev/null 2>&1 || { bad "llama-server missing. Run: pkg install llama-cpp"; exit 1; }

# Keep Android from freezing/killing us in the background.
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock

cleanup() {
  say "shutting down"
  [ -n "${BRAIN_PID:-}" ] && kill "$BRAIN_PID" 2>/dev/null
  [ -n "${LLM_PID:-}" ] && kill "$LLM_PID" 2>/dev/null
  command -v termux-wake-unlock >/dev/null 2>&1 && termux-wake-unlock
  exit 0
}
trap cleanup INT TERM

# Anything already on our ports is a stale run from before.
pkill -f "llama-server.*--port $LLM_PORT" 2>/dev/null
pkill -f "reply_server.py" 2>/dev/null
sleep 1

say "starting llama-server (this takes 5-30s to load the model)"
llama-server -m "$MODEL" -c "$CTX" -t "$THREADS" \
  --host 127.0.0.1 --port "$LLM_PORT" --no-webui >"$HERE/llama.log" 2>&1 &
LLM_PID=$!

# Wait for the model to actually answer before declaring victory.
say "waiting for the model to come up..."
for i in $(seq 1 90); do
  if curl -s --max-time 2 "http://127.0.0.1:$LLM_PORT/health" >/dev/null 2>&1; then
    say "model ready after ${i}s"
    break
  fi
  if ! kill -0 "$LLM_PID" 2>/dev/null; then
    bad "llama-server died. Last lines of llama.log:"; tail -20 "$HERE/llama.log"; exit 1
  fi
  sleep 1
  if [ "$i" -eq 90 ]; then bad "model did not load in 90s — check llama.log"; exit 1; fi
done

say "starting reply_server on 127.0.0.1:$BRAIN_PORT"
BRAIN_PORT="$BRAIN_PORT" python "$HERE/reply_server.py" &
BRAIN_PID=$!
sleep 2

if curl -s --max-time 3 "http://127.0.0.1:$BRAIN_PORT/health" | grep -q ok; then
  say "stack is up."
  say "test it:  curl -X POST http://127.0.0.1:$BRAIN_PORT/reply -d 'text=are you around&sender=Test'"
  say "logs:     $HERE/replies.log   and   $HERE/llama.log"
  say "Ctrl-C to stop."
else
  bad "reply_server did not start"
fi

wait
