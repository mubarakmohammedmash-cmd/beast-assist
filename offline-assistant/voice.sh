#!/data/data/com.termux/files/usr/bin/bash
# voice.sh — hold-to-talk voice command, fully offline.
#
#   bash voice.sh        # records until silence/stop, transcribes, runs it
#
# Needs (one-time):
#   pkg install termux-api ffmpeg
#   + the Termux:API app from F-Droid, with Microphone permission granted
#   + whisper.cpp built (see README section 5)
#
# The audio never leaves the phone, and neither does the transcript.

set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
WHISPER_BIN="${WHISPER_BIN:-$HOME/whisper.cpp/build/bin/whisper-cli}"
WHISPER_MODEL="${WHISPER_MODEL:-$HOME/whisper.cpp/models/ggml-base.bin}"
RAW="$HERE/.mic.raw.wav"
WAV="$HERE/.mic.16k.wav"
SECONDS_TO_RECORD="${SECONDS_TO_RECORD:-12}"

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }

command -v termux-microphone-record >/dev/null 2>&1 || {
  echo "termux-api missing: pkg install termux-api (and install the Termux:API app)"; exit 1; }
[ -x "$WHISPER_BIN" ] || { echo "whisper-cli not found at $WHISPER_BIN"; exit 1; }
[ -f "$WHISPER_MODEL" ] || { echo "whisper model not found at $WHISPER_MODEL"; exit 1; }

say "listening... speak now (${SECONDS_TO_RECORD}s)"
termux-microphone-record -f "$RAW" -l "$SECONDS_TO_RECORD" -e aac >/dev/null 2>&1

# wait for the recording to finish rather than guessing
sleep "$((SECONDS_TO_RECORD + 1))"
termux-microphone-record -q >/dev/null 2>&1

[ -s "$RAW" ] || { echo "No audio captured - check the Termux:API microphone permission."; exit 1; }

say "transcribing locally"
ffmpeg -y -loglevel error -i "$RAW" -ar 16000 -ac 1 "$WAV" || { echo "ffmpeg failed"; exit 1; }
TEXT="$("$WHISPER_BIN" -m "$WHISPER_MODEL" -f "$WAV" -l en -nt -np 2>/dev/null | tr '\n' ' ' | sed 's/  */ /g')"
rm -f "$RAW" "$WAV"

TEXT="$(printf '%s' "$TEXT" | sed 's/^ *//; s/ *$//')"
[ -n "$TEXT" ] || { echo "Heard nothing. Try again, slightly closer to the mic."; exit 1; }

say "heard: $TEXT"
# Any extra flags go to the assistant, e.g.  bash voice.sh --speak
python "$HERE/assistant.py" "$TEXT" --yes "$@"
