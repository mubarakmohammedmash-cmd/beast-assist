#!/data/data/com.termux/files/usr/bin/bash
# voice-picker.sh — hear the assistant's voice options and pick one.
#
#   bash voice-picker.sh              play every voice in turn, then choose
#   bash voice-picker.sh --list       just list them
#   bash voice-picker.sh --try deep   hear one
#
# Two backends, whichever is available:
#   Piper     offline neural TTS. Distinct, natural voices, ~60 MB each.
#             Needs a voice .onnx file. Best quality, fully offline.
#   Android   built-in Text-to-Speech engine via termux-tts-speak.
#             Zero setup, works everywhere, sounds like a satnav.
#
# Android TTS can't really change character, so the presets differ by rate and
# pitch. That's a real limitation of the engine, not laziness.

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
PIPER_BIN="${PIPER_BIN:-$(command -v piper 2>/dev/null || true)}"
PIPER_VOICES_DIR="${PIPER_VOICES_DIR:-$HERE/piper-voices}"

C_OK=$'\033[1;32m'; C_INF=$'\033[1;36m'; C_WARN=$'\033[1;33m'; C_ERR=$'\033[1;31m'; C_OFF=$'\033[0m'
say()  { printf '%s==>%s %s\n' "$C_INF" "$C_OFF" "$*"; }
ok()   { printf '%s ✓ %s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%swarn%s %s\n' "$C_WARN" "$C_OFF" "$*"; }
die()  { printf '%sfail%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }

SAMPLE="${SAMPLE:-Reminder set for six pm. Chidi called twice while you were out, and the report is queued to send as soon as you are back online.}"

# name|rate|pitch|description
PRESETS=(
  "calm|0.95|1.00|steady and even, the default"
  "bright|1.05|1.20|lighter and quicker, more upbeat"
  "deep|0.90|0.80|lower and slower, easier to hear across a room"
  "brisk|1.20|1.05|fast and clipped, for short confirmations"
)

piper_voices() {
  [ -n "$PIPER_BIN" ] || return 1
  [ -d "$PIPER_VOICES_DIR" ] || return 1
  local f found=0
  for f in "$PIPER_VOICES_DIR"/*.onnx; do
    [ -f "$f" ] || continue
    basename "$f" .onnx
    found=1
  done
  [ "$found" = "1" ]
}

have_termux_tts() { command -v termux-tts-speak >/dev/null 2>&1; }

speak_android() {
  local rate="$1" pitch="$2" text="$3"
  have_termux_tts || die "termux-tts-speak missing: pkg install termux-api + install the Termux:API app"
  termux-tts-speak -l "${TTS_LANGUAGE:-en}" -r "$rate" -p "$pitch" "$text" >/dev/null 2>&1
}

speak_piper() {
  local voice="$1" text="$2"
  local onnx="$PIPER_VOICES_DIR/$voice.onnx"
  local wav="${TMPDIR:-/tmp}/tts-$$.wav"
  [ -f "$onnx" ] || die "no such piper voice: $onnx"
  printf '%s' "$text" | "$PIPER_BIN" --model "$onnx" --output_file "$wav" 2>/dev/null \
    || die "piper failed (check the .onnx and its .json config sit together)"
  if command -v termux-media-player >/dev/null 2>&1; then
    termux-media-player play "$wav" >/dev/null 2>&1
    sleep 1
    # media-player is async; wait roughly the clip length, then stop it
    sleep "$(python - "$wav" <<'PY' 2>/dev/null || echo 4
import wave, sys
try:
    with wave.open(sys.argv[1], "rb") as w:
        print(max(2, int(w.getnframes() / w.getframerate())))
except Exception:
    print(4)
PY
)"
    termux-media-player stop >/dev/null 2>&1
  else
    warn "termux-media-player missing, can't play $wav"
  fi
  rm -f "$wav"
}

save_choice() {
  local name="$1" backend="$2"
  python - "$HERE/config.json" "$name" "$backend" <<'PY'
import json, sys
path, name, backend = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    c = json.load(open(path))
except Exception:
    c = {}
c["speak"] = True
c["tts_preset"] = name
c["tts_backend"] = backend
json.dump(c, open(path, "w"), indent=2)
print(f"  saved to config.json: tts_preset={name}, tts_backend={backend}, speak=true")
PY
}

list_voices() {
  if piper_voices >/dev/null 2>&1; then
    say "Piper voices found in $PIPER_VOICES_DIR:"
    piper_voices | sed 's/^/  - /'
    return
  fi
  if have_termux_tts; then
    say "Android TTS presets:"
    local p
    for p in "${PRESETS[@]}"; do
      IFS='|' read -r name rate pitch desc <<< "$p"
      printf '  %-8s rate %-5s pitch %-5s %s\n' "$name" "$rate" "$pitch" "$desc"
    done
    echo
    echo "  (Add piper-voices/*.onnx for real distinct voices — see README.)"
    return
  fi
  die "No TTS available. Install Termux:API, or add piper voices."
}

preview() {
  local want="$1"
  if piper_voices >/dev/null 2>&1; then
    speak_piper "$want" "$SAMPLE"
    return
  fi
  local p
  for p in "${PRESETS[@]}"; do
    IFS='|' read -r name rate pitch desc <<< "$p"
    if [ "$name" = "$want" ]; then
      say "playing '$name' — $desc"
      say "  \"$SAMPLE\""
      speak_android "$rate" "$pitch" "$SAMPLE"
      return
    fi
  done
  die "unknown voice '$want'. Try: bash voice-picker.sh --list"
}

choose() {
  list_voices
  echo
  say "playing them one at a time. Listen for which one you'd want reading you"
  say "a reminder at 6am without being annoying."
  echo

  if piper_voices >/dev/null 2>&1; then
    local v
    for v in $(piper_voices); do
      printf '  ▸ %s\n' "$v"
      speak_piper "$v" "$SAMPLE"
      sleep 1
    done
    echo
    read -r -p "Type the voice you want: " choice
    [ -n "${choice:-}" ] || die "nothing chosen"
    piper_voices | grep -qx "$choice" || die "'$choice' isn't one of the listed voices"
    save_choice "$choice" "piper"
    ok "assistant will speak with piper voice: $choice"
    echo "  try it:  python assistant.py --say \"hello, I am your assistant\""
    return
  fi

  local p
  for p in "${PRESETS[@]}"; do
    IFS='|' read -r name rate pitch desc <<< "$p"
    printf '  ▸ %-8s %s\n' "$name" "$desc"
    speak_android "$rate" "$pitch" "$SAMPLE"
    sleep 1
  done
  echo
  read -r -p "Type the voice you want [calm/bright/deep/brisk]: " choice
  choice="${choice:-calm}"
  local found=0
  for p in "${PRESETS[@]}"; do
    IFS='|' read -r name _ _ _ <<< "$p"
    [ "$name" = "$choice" ] && found=1
  done
  [ "$found" = "1" ] || die "'$choice' isn't a preset. Try: calm, bright, deep, brisk"
  save_choice "$choice" "android"
  ok "assistant will speak with: $choice"
  echo "  try it:  python assistant.py --say \"hello, I am your assistant\""
}

case "${1:-}" in
  --list) list_voices ;;
  --try)  [ -n "${2:-}" ] || die "usage: --try <voice-name>"; preview "$2" ;;
  *)      choose ;;
esac
