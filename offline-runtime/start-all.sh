#!/data/data/com.termux/files/usr/bin/bash
# start-all.sh — boot all of Beast Assist with one command.
#
#   bash start-all.sh              foreground, supervised, Ctrl-C stops all
#   bash start-all.sh --daemon     detach (used by the boot script)
#   bash start-all.sh --verify     add a live model round-trip after boot
#
# Layout it expects:
#   ~/offline-runtime/   (this script + config.env)
#   ~/offline-autoreply/ (reply_server.py etc.)
#   ~/offline-assistant/ (assistant.py etc.)
#
# Safe to re-run: it kills stale copies of its own processes first.

set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN="$HERE/run"
LOGS="$HERE/logs"
mkdir -p "$RUN" "$LOGS"

# shellcheck source=/dev/null
[ -f "$HERE/config.env" ] && . "$HERE/config.env"

MODEL="${MODEL:-$HOME/models/model.gguf}"
CTX="${CTX:-4096}"
THREADS="${THREADS:-4}"
LLM_PORT="${LLM_PORT:-8080}"
BRAIN_PORT="${BRAIN_PORT:-8077}"
MACRO_PORT="${MACRO_PORT:-8090}"
ENABLE_AUTOREPLY="${ENABLE_AUTOREPLY:-1}"
ENABLE_ONLINESYNC="${ENABLE_ONLINESYNC:-1}"
CHECK_EVERY="${CHECK_EVERY:-10}"
MAX_RESTARTS="${MAX_RESTARTS:-5}"
RESTART_WINDOW="${RESTART_WINDOW:-600}"
LOG_MAX_BYTES="${LOG_MAX_BYTES:-5000000}"

AUTOREPLY="$(cd "$HERE" && cd "${AUTOREPLY_DIR:-../offline-autoreply}" 2>/dev/null && pwd || echo "")"
ASSISTANT="$(cd "$HERE" && cd "${ASSISTANT_DIR:-../offline-assistant}" 2>/dev/null && pwd || echo "")"

DAEMON=0
VERIFY=0
for a in "$@"; do
  case "$a" in
    --daemon) DAEMON=1 ;;
    --verify) VERIFY=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
  esac
done

# ── output helpers ───────────────────────────────────────────────────────────
if [ -t 1 ]; then
  C_OK=$'\033[1;32m'; C_INF=$'\033[1;36m'; C_WARN=$'\033[1;33m'; C_ERR=$'\033[1;31m'; C_OFF=$'\033[0m'
else
  C_OK=''; C_INF=''; C_WARN=''; C_ERR=''; C_OFF=''
fi

# Kill a running copy of a script by inspecting /proc/<pid>/cmdline argv, not by
# substring-matching the whole command line. pkill -f would also match any shell
# whose typed command happens to contain the script's name -- including the
# terminal that launched us, which is a nasty way to lose a session.
kill_script() {
  local base="$1" pid a d
  local -a argv
  for d in /proc/[0-9]*; do
    pid="${d#/proc/}"
    [ "$pid" = "$$" ] && continue
    [ -r "$d/cmdline" ] || continue
    argv=()
    mapfile -d '' -t argv < "$d/cmdline" 2>/dev/null || continue
    [ "${#argv[@]}" -eq 0 ] && continue
    for a in "${argv[0]:-}" "${argv[1]:-}" "${argv[2]:-}" "${argv[3]:-}"; do
      if [ "$(basename "${a:-}")" = "$base" ]; then
        kill "$pid" 2>/dev/null && return 0
        break
      fi
    done
  done
  return 1
}

say()  { printf '%s==>%s %s\n' "$C_INF" "$C_OFF" "$*"; }
ok()   { printf '%s ok %s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%swarn%s %s\n' "$C_WARN" "$C_OFF" "$*"; }
die()  { printf '%sfail%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }
ts()   { date '+%Y-%m-%d %H:%M:%S'; }
rlog() { printf '[%s] %s\n' "$(ts)" "$*" >> "$LOGS/runtime.log"; [ -t 1 ] && printf '[%s] %s\n' "$(ts)" "$*"; }

rotate() {
  local f="$1"
  if [ -f "$f" ]; then
    local sz; sz=$(wc -c < "$f" 2>/dev/null || echo 0)
    if [ "${sz:-0}" -gt "$LOG_MAX_BYTES" ]; then
      mv -f "$f" "$f.1" 2>/dev/null
    fi
  fi
}

# Is something answering on a port right now?
healthy() {
  local port="$1" path="${2:-/health}"
  curl -s --max-time 3 "http://127.0.0.1:$port$path" 2>/dev/null | grep -qiE 'ok|"status"'
}

port_open() { (curl -s --max-time 1 "http://127.0.0.1:$1/" >/dev/null 2>&1) && echo up || echo down; }

# ── preflight ────────────────────────────────────────────────────────────────
say "Beast Assist — $(ts)"

[ -f "$MODEL" ] || die "Model not found: $MODEL
   Edit $HERE/config.env and set MODEL= to your .gguf file.
   Nothing here can run without it."
command -v llama-server >/dev/null 2>&1 || die "llama-server missing. In Termux: pkg install llama-cpp"
command -v curl >/dev/null 2>&1 || die "curl missing. pkg install curl"

[ "$ENABLE_ONLINESYNC" = "1" ] && [ ! -f "$HERE/online-sync.py" ] && {
  warn "online-sync.py missing — queued email will not send automatically"
  ENABLE_ONLINESYNC=0
}

[ -n "$AUTOREPLY" ] && [ -f "$AUTOREPLY/reply_server.py" ] || {
  [ "$ENABLE_AUTOREPLY" = "1" ] && warn "reply_server.py not found in ${AUTOREPLY_DIR:-../offline-autoreply} — skipping auto-reply"
  ENABLE_AUTOREPLY=0
}

MODEL_MB=$(( $(wc -c < "$MODEL") / 1024 / 1024 ))
ok "model: $(basename "$MODEL") (${MODEL_MB} MB, ctx $CTX, ${THREADS} threads)"

# RAM sanity check: the model plus ~1 GB of context/overhead must fit.
if command -v free >/dev/null 2>&1; then
  AVAIL_MB=$(free -m 2>/dev/null | awk '/^Mem:/{print $7}')
  if [ -n "${AVAIL_MB:-}" ]; then
    NEED_MB=$(( MODEL_MB + 1000 ))
    if [ "$AVAIL_MB" -lt "$NEED_MB" ]; then
      warn "only ${AVAIL_MB} MB RAM available, need about ${NEED_MB} MB."
      warn "Android may kill the model. Drop to a smaller quant or lower CTX."
    else
      ok "RAM: ${AVAIL_MB} MB available, need ~${NEED_MB} MB"
    fi
  fi
fi

# Keep the CPU awake. Android throttles/freezes background work without this.
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null && ok "wakelock held"
else
  warn "termux-wake-lock not found (pkg install termux-api) — Android may freeze us"
fi

# ── supervisor state ─────────────────────────────────────────────────────────
echo $$ > "$RUN/supervisor.pid"
LLM_PID=""; BRAIN_PID=""; SYNC_PID=""
LLM_FAILS=0; LLM_FIRST_FAIL=0
BRAIN_FAILS=0; BRAIN_FIRST_FAIL=0
SYNC_FAILS=0; SYNC_FIRST_FAIL=0
SHUTTING_DOWN=0

cleanup() {
  [ "$SHUTTING_DOWN" = "1" ] && return
  SHUTTING_DOWN=1
  say "shutting down"
  [ -n "$SYNC_PID" ] && kill "$SYNC_PID" 2>/dev/null
  [ -n "$BRAIN_PID" ] && kill "$BRAIN_PID" 2>/dev/null
  [ -n "$LLM_PID" ] && kill "$LLM_PID" 2>/dev/null
  sleep 1
  [ -n "$SYNC_PID" ] && kill -9 "$SYNC_PID" 2>/dev/null
  [ -n "$BRAIN_PID" ] && kill -9 "$BRAIN_PID" 2>/dev/null
  [ -n "$LLM_PID" ] && kill -9 "$LLM_PID" 2>/dev/null
  rm -f "$RUN"/*.pid 2>/dev/null
  command -v termux-wake-unlock >/dev/null 2>&1 && termux-wake-unlock 2>/dev/null
  termux-notification-remove offline-ai 2>/dev/null
  rlog "stopped"
  exit 0
}

start_llm() {
  rotate "$LOGS/llama.log"
  kill_script "llama-server" && sleep 1
  llama-server -m "$MODEL" -c "$CTX" -t "$THREADS" \
    --host 127.0.0.1 --port "$LLM_PORT" --no-webui \
    >>"$LOGS/llama.log" 2>&1 &
  LLM_PID=$!
  echo "$LLM_PID" > "$RUN/llama.pid"
  rlog "llama-server started (pid $LLM_PID)"
}

start_brain() {
  rotate "$LOGS/reply_server.log"
  # Clear any orphan still holding the port, or the new one dies instantly on
  # "address already in use" and burns the restart budget for no reason.
  kill_script "reply_server.py" && sleep 1
  # exec: makes $! the python pid itself, so kill -9 on our pidfile actually
  # stops the brain instead of leaving an orphan holding the port.
  ( cd "$AUTOREPLY" && exec env BRAIN_PORT="$BRAIN_PORT" LLM_PORT="$LLM_PORT" \
      python reply_server.py >>"$LOGS/reply_server.log" 2>&1 ) &
  BRAIN_PID=$!
  echo "$BRAIN_PID" > "$RUN/brain.pid"
  rlog "reply_server started (pid $BRAIN_PID)"
}

start_sync() {
  kill_script "online-sync.py" && sleep 1
  ( cd "$HERE" && exec env ONLINE_CHECK_EVERY="${ONLINE_SYNC_EVERY:-20}" \
      ONLINE_MAX_ATTEMPTS="${ONLINE_MAX_ATTEMPTS:-5}" ASSISTANT_DIR="$ASSISTANT" \
      PROBE="${ONLINE_PROBE:-}" \
      python "$HERE/online-sync.py" >>"$LOGS/online.log" 2>&1 ) &
  SYNC_PID=$!
  echo "$SYNC_PID" > "$RUN/sync.pid"
  rlog "online-sync started (pid $SYNC_PID)"
}

wait_llm() {
  local i
  for i in $(seq 1 120); do
    if healthy "$LLM_PORT" /health; then
      ok "model ready (${i}s)"
      return 0
    fi
    if [ -n "$LLM_PID" ] && ! kill -0 "$LLM_PID" 2>/dev/null; then
      warn "llama-server died while loading. Tail of llama.log:"
      tail -15 "$LOGS/llama.log" 2>/dev/null | sed 's/^/    /'
      return 1
    fi
    sleep 1
  done
  warn "model did not become ready in 120s — check $LOGS/llama.log"
  return 1
}

# ── clear out stale copies of our own processes ──────────────────────────────
kill_script "llama-server" && warn "stopped a stale llama-server"
kill_script "reply_server.py" && warn "stopped a stale reply_server"
sleep 1

# ── boot ─────────────────────────────────────────────────────────────────────
if healthy "$LLM_PORT" /health; then
  ok "a healthy llama-server is already on :$LLM_PORT — adopting it"
else
  say "loading the model (5–30s, be patient)"
  start_llm
  wait_llm || { rlog "FATAL: model would not load"; exit 1; }
fi

if [ "$ENABLE_AUTOREPLY" = "1" ]; then
  start_brain
  sleep 2
  if healthy "$BRAIN_PORT"; then
    ok "auto-replier brain on 127.0.0.1:$BRAIN_PORT"
  else
    warn "brain did not answer on :$BRAIN_PORT — see $LOGS/reply_server.log"
  fi
fi

if [ "$ENABLE_ONLINESYNC" = "1" ] && [ -n "$ASSISTANT" ]; then
  start_sync
  sleep 1
  if kill -0 "$SYNC_PID" 2>/dev/null; then
    ok "online-sync watching for connectivity (queued email sends itself)"
  else
    warn "online-sync failed to start — see $LOGS/online.log"
  fi
fi

if [ "$VERIFY" = "1" ]; then
  say "live round-trip through the model"
  RESP=$(curl -s --max-time 60 "http://127.0.0.1:$LLM_PORT/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    -d '{"model":"local","messages":[{"role":"user","content":"Reply with the single word: ready"}],"max_tokens":8}' \
    | python -c 'import sys,json;print(json.load(sys.stdin)["choices"][0]["message"]["content"].strip())' 2>/dev/null)
  if [ -n "${RESP:-}" ]; then ok "model replied: ${RESP:0:60}"; else warn "model did not answer — check $LOGS/llama.log"; fi
fi

[ -n "$ASSISTANT" ] && [ -f "$ASSISTANT/assistant.py" ] && \
  ok "assistant CLI ready: cd $ASSISTANT && python assistant.py \"call Chidi\""

if [ "$ENABLE_AUTOREPLY" = "1" ]; then
  if curl -s --max-time 2 "http://127.0.0.1:$MACRO_PORT/" >/dev/null 2>&1; then
    ok "MacroDroid HTTP server up on :$MACRO_PORT"
  else
    warn "nothing on :$MACRO_PORT — MacroDroid's HTTP server may be off (MACROS.md)"
  fi
fi

# Status notification, so you can see at a glance that it's alive.
if command -v termux-notification >/dev/null 2>&1; then
  termux-notification --id offline-ai --title "Beast Assist running" \
    --content "model :$LLM_PORT · brain :$BRAIN_PORT" --priority low 2>/dev/null
fi

rlog "stack up: llm=$LLM_PID autoreply=${BRAIN_PID:-off} sync=${SYNC_PID:-off}"

if [ "$DAEMON" = "1" ]; then
  ok "running in the background. Stop with: bash $HERE/stop-all.sh"
else
  say "supervising — Ctrl-C to stop everything"
fi

# ── supervisor loop ──────────────────────────────────────────────────────────
trap cleanup INT TERM
trap '' HUP

while :; do
  sleep "$CHECK_EVERY"
  [ "$SHUTTING_DOWN" = "1" ] && exit 0

  # model
  if ! healthy "$LLM_PORT" /health; then
    if [ -n "$LLM_PID" ] && ! kill -0 "$LLM_PID" 2>/dev/null; then
      NOW=$(date +%s)
      [ "$LLM_FAILS" = "0" ] && LLM_FIRST_FAIL=$NOW
      if [ $(( NOW - LLM_FIRST_FAIL )) -gt "$RESTART_WINDOW" ] || [ "$LLM_FAILS" -eq 0 ]; then :; fi
      LLM_FAILS=$(( LLM_FAILS + 1 ))
      if [ "$LLM_FAILS" -gt "$MAX_RESTARTS" ] && [ $(( NOW - LLM_FIRST_FAIL )) -lt "$RESTART_WINDOW" ]; then
        rlog "model crashed $LLM_FAILS times in $(( NOW - LLM_FIRST_FAIL ))s — giving up (likely out of RAM)"
        [ -t 1 ] && die "gave up on the model. Try a smaller model or lower CTX in config.env."
        exit 1
      fi
      rlog "model died (fail #$LLM_FAILS) — restarting"
      rotate "$LOGS/llama.log"
      start_llm
      wait_llm || rlog "model restart did not come up"
    fi
  else
    LLM_FAILS=0
  fi

  # brain
  if [ "$ENABLE_AUTOREPLY" = "1" ]; then
    if [ -n "$BRAIN_PID" ] && ! kill -0 "$BRAIN_PID" 2>/dev/null; then
      NOW=$(date +%s)
      [ "$BRAIN_FAILS" = "0" ] && BRAIN_FIRST_FAIL=$NOW
      BRAIN_FAILS=$(( BRAIN_FAILS + 1 ))
      if [ "$BRAIN_FAILS" -gt "$MAX_RESTARTS" ] && [ $(( NOW - BRAIN_FIRST_FAIL )) -lt "$RESTART_WINDOW" ]; then
        rlog "brain crashed $BRAIN_FAILS times — giving up"
        ENABLE_AUTOREPLY=0
      else
        rlog "brain died (fail #$BRAIN_FAILS/#$MAX_RESTARTS) — restarting"
        start_brain
        sleep 3
        if ! healthy "$BRAIN_PORT"; then
          rlog "brain still not answering; last log line: $(tail -1 "$LOGS/reply_server.log" 2>/dev/null)"
        fi
      fi
    elif ! healthy "$BRAIN_PORT"; then
      : # process alive but not answering; leave it, it may be mid-write
    fi
  fi

  # online sync (queued network tasks)
  if [ "$ENABLE_ONLINESYNC" = "1" ]; then
    if [ -n "$SYNC_PID" ] && ! kill -0 "$SYNC_PID" 2>/dev/null; then
      NOW=$(date +%s)
      [ "$SYNC_FAILS" = "0" ] && SYNC_FIRST_FAIL=$NOW
      SYNC_FAILS=$(( SYNC_FAILS + 1 ))
      if [ "$SYNC_FAILS" -gt "$MAX_RESTARTS" ] && [ $(( NOW - SYNC_FIRST_FAIL )) -lt "$RESTART_WINDOW" ]; then
        rlog "online-sync crashed $SYNC_FAILS times — giving up (queue still on disk)"
        ENABLE_ONLINESYNC=0
      else
        rlog "online-sync died (fail #$SYNC_FAILS) — restarting"
        start_sync
        sleep 2
      fi
    fi
  fi
done
