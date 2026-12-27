#!/data/data/com.termux/files/usr/bin/bash
# stop-all.sh — shut Beast Assist down cleanly (including a detached start-all).
#
# Kills by pidfile first. The pattern fallback deliberately ignores this script
# and its parents: pkill -f matches any command line containing the pattern,
# which otherwise includes the very shell that invoked us.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
[ -f "$HERE/config.env" ] && . "$HERE/config.env"
LLM_PORT="${LLM_PORT:-8080}"
RUN="$HERE/run"

say() { printf '%s==>%s %s\n' $'\033[1;36m' $'\033[0m' "$*"; }

SELF=$$
PARENT=$PPID

# Match on argv, never on the whole command line: pkill -f would happily kill
# the shell that invoked us if its command text contained the pattern.
kill_pattern() {
  local base="$1" label="$2" pid a d
  local -a argv
  for d in /proc/[0-9]*; do
    pid="${d#/proc/}"
    [ "$pid" = "$SELF" ] && continue
    [ "$pid" = "$PARENT" ] && continue
    [ -r "$d/cmdline" ] || continue
    argv=()
    mapfile -d '' -t argv < "$d/cmdline" 2>/dev/null || continue
    [ "${#argv[@]}" -eq 0 ] && continue
    for a in "${argv[0]:-}" "${argv[1]:-}" "${argv[2]:-}" "${argv[3]:-}"; do
      if [ "$(basename "${a:-}")" = "$base" ]; then
        kill "$pid" 2>/dev/null && say "stopped $label (pid $pid)"
        break
      fi
    done
  done
  return 0
}

# 1. pidfiles: precise, and what we normally rely on.
for f in "$RUN"/sync.pid "$RUN"/brain.pid "$RUN"/llama.pid "$RUN"/supervisor.pid; do
  [ -f "$f" ] || continue
  pid=$(cat "$f" 2>/dev/null)
  if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null && say "stopped $(basename "$f" .pid) (pid $pid)"
  fi
  rm -f "$f"
done

# 2. pattern fallback for anything the supervisor respawned on the way out.
kill_pattern "online-sync.py" "online-sync"
kill_pattern "reply_server.py" "reply_server"
kill_pattern "llama-server" "llama-server"
kill_pattern "start-all.sh" "supervisor"

command -v termux-wake-unlock >/dev/null 2>&1 && termux-wake-unlock 2>/dev/null
command -v termux-notification-remove >/dev/null 2>&1 && termux-notification-remove offline-ai 2>/dev/null
say "done"
