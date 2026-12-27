# Beast Assist — the assistant

One command line that calls people, sets alarms, books appointments, remembers
things, and answers questions — with the radio off and the model on your own
phone.

```bash
python assistant.py "call Chidi"
python assistant.py "remind me to take my drugs at 9pm"
python assistant.py "appointment with the dentist on tuesday at 11am"
python assistant.py "set alarm for 5:45am"
python assistant.py "what is the capital of Kenya"
bash voice.sh                      # say any of the above out loud
```

---

## Read this first: what "offline" can and cannot mean

Your list splits cleanly in three. Being straight about this saves you a week.

| Capability | Truly offline? | Notes |
|---|---|---|
| Voice → text | ✅ yes | whisper.cpp on-device, ~140 MB model |
| Understanding the command | ✅ yes | local 3B model |
| Phone calls | ✅ yes | cellular voice doesn't need data; dialing is an intent |
| SMS | ✅ yes | needs network only if your carrier is VoLTE-only |
| Alarms, timers | ✅ yes | Android Clock intents |
| Calendar events + reminders | ✅ yes | written to the local calendar DB |
| Notes, to-dos, answering questions | ✅ yes | local files, local model |
| Toggling Wi-Fi / Bluetooth | ⚠️ partial | Android blocks silent Wi-Fi toggle; prompts appear |
| **Email** | ❌ **no** | SMTP requires a live connection. Queued, then sent **automatically** when you're back online |
| WhatsApp | ❌ no | needs data to deliver, always |
| Reading your calendar ("what's next?") | ❌ no | Termux lacks calendar permission (see MACROS.md) |

**Email is the one that can't be faked.** Sending mail means an SMTP handshake
with a server somewhere; there is no local trick around it. So the assistant
**composes offline, queues, and flushes when a connection returns** — which is
what you actually want during a NEPA outage or a bad data day. Same for WhatsApp,
which is why the auto-replier in the sibling project is "offline" in the privacy
sense, not the no-connectivity sense.

Everything else on your list genuinely runs with the network off.

```
   you speak or type
           │
           ▼
   whisper.cpp (local)  ──►  assistant.py  ──►  local 3B model
                              │  rules first, model second
                              ▼
        ┌─────────────┬───────┴──────┬──────────────┐
        ▼             ▼              ▼              ▼
  Android intents  MacroDroid    outbox/queue    notes.md
  (alarm, timer,   (call, SMS,   (email, sends   (things to
   calendar form)   calendar,     when online)    remember)
                    toggles)
```

---

## Why rules first, model second

Ask a 3B model to turn "remind me at 9pm" into a timestamp and it will be right
most of the time. "Most of the time" is not good enough for an alarm.

So `assistant.py` parses time **deterministically** — plain regex, no model — and
only uses the LLM for the genuinely fuzzy parts (extracting who to call, tidying
an email, answering a question).

It handles, correctly, with no model involved:

| You say | It books |
|---|---|
| `in 20 minutes` / `in two hours` / `in 3 days` | now + delta |
| `for 45 minutes` | timer |
| `at 7pm` / `at 14:30` / `at 7` (= 19:00) | today or tomorrow if past |
| `tonight at 8` | 20:00 today, never 08:00 |
| `tomorrow morning at 6` | tomorrow 06:00 |
| `on tuesday at 11am` / `friday 9am` | next occurrence of that weekday |
| `tomorrow` (no time) | 09:00 — and it tells you it assumed that |

And it strips the time out of the title, so you get **"Take my drugs"**, not
"Take my drugs at 9pm".

---

## Setup

Assuming Termux + llama.cpp are already working from the auto-reply project.

### 1. Files

```bash
mkdir -p ~/offline-assistant && cd ~/offline-assistant
# copy assistant.py, config.json, voice.sh, MACROS.md here
cp contacts.example.json contacts.json
nano contacts.json          # put your real numbers in
```

> **Shortcut:** `bash ~/offline-runtime/start-all.sh` starts the model and the
> auto-replier together and keeps them alive across reboots. See
> `offline-runtime/README.md`. The manual way is below.

### 2. Start the brain

Same local model as before:

```bash
llama-server -m ~/models/model.gguf -c 4096 -t 4 --host 127.0.0.1 --port 8080
```

Leave it running in one Termux session. `assistant.py` talks to it on 8080.

### 3. Try it without MacroDroid

```bash
python assistant.py "set alarm for 6:30am"
python assistant.py "remind me in 20 minutes to check the pot"
python assistant.py "note buy tomatoes"
python assistant.py "what is 15% of 2400"
```

Alarms, timers, notes and questions work immediately — they're pure Android
intents and local files, no macro needed.

### 4. Add the phone-call / SMS / calendar macros

Follow **MACROS.md**. That's four small macros and a port change. Then:

```bash
python assistant.py "call Chidi" --yes
```

Calls and texts ask for confirmation by default (`--yes` skips it) because
auto-dialling the wrong person is worse than typing `--yes`.

### 5. Email queue

```bash
python assistant.py "email the report to chidi@example.com"
```

That's it — you don't flush it by hand. `online-sync.py` (part of
`offline-runtime`) watches connectivity and sends the queue the moment a
connection appears. Manual flush still exists for testing:

```bash
python assistant.py --flush-email          # try now
python3 ../offline-runtime/online-sync.py --status   # what's waiting
```

Put your SMTP details in `config.json`. For Gmail: `smtp.gmail.com`, port 587,
your address as `user`, and an **App Password** (not your account password —
Google blocks that). Generate one at myaccount.google.com → Security → App
passwords.

Keep that file private: `chmod 600 config.json`.

### 6. Online brain (optional)

When you have signal, the assistant can use a much stronger cloud model and fall
back to the local one when it drops. Off by default — turning it on means your
commands leave the phone.

```json
"prefer_online": true,
"upstream_online": "https://api.groq.com/openai/v1/chat/completions",
"online_model": "llama-3.3-70b-versatile",
"online_api_key": "gsk_..."
```

```bash
python assistant.py "explain compound interest"            # cloud if online
python assistant.py "explain compound interest" --offline  # force local
```

The answer line reports which answered: `[via online]` or `[via local]`. The
auto-replier never uses the cloud — other people's messages stay on the phone.

### 7. Voice

Two directions, and they are independent:

**Your voice in** — `voice.sh` records, transcribes with whisper.cpp, runs the
command. Setup in the box below; nothing leaves the phone.

**The assistant's voice out** — pick a voice, then replies are spoken:

```bash
bash voice-picker.sh              # hear each voice, pick one, saves to config
bash voice-picker.sh --list       # just list them
bash voice-picker.sh --try deep   # hear one
python assistant.py --say "hello, I am your assistant"
python assistant.py "remind me to push the code at 6pm" --speak
bash voice.sh --speak             # speak the reply to a spoken command
```

#### The four built-in voices

| Voice | Character |
|---|---|
| `calm` | steady and even — the default, best for reminders |
| `bright` | lighter and quicker, more upbeat |
| `deep` | lower and slower, cuts through background noise |
| `brisk` | fast and clipped, for short confirmations |

Honest limitation: Android's built-in TTS engine only exposes **rate and
pitch**, so these are the same voice speaking four ways, not four different
people. That's the engine, not a shortcut I took.

#### Real distinct voices (optional)

Piper is offline neural TTS — genuinely different speakers, ~60 MB per voice,
still no network:

```bash
mkdir -p ~/offline-assistant/piper-voices
# grab any *.onnx + its *.onnx.json from the piper voices collection
bash voice-picker.sh              # it lists piper voices when it finds them
```

If it runs on your device, set it as the backend and the picker stays the same:

```json
"tts_backend": "piper",
"piper_voice": "en_US-amy-medium"
```

Piper needs onnxruntime, which is a heavier install on Termux than everything
else here. If it fights you, the Android presets always work — that's why they're
the default rather than the fallback.

**Not included, deliberately:** a clone of *your* voice. That needs a training
pipeline on a GPU with hours of audio, not a phone, and nothing here pretends
otherwise.

#### Voice input setup

```bash
pkg install termux-api ffmpeg git cmake clang
# + the Termux:API app from F-Droid, with Microphone permission

cd ~ && git clone --depth 1 https://github.com/ggml-org/whisper.cpp
cd whisper.cpp
bash ./models/download-ggml-model.sh base     # ~142 MB, multilingual
cmake -S . -B build -DGGML_NO_OPENMP=ON && cmake --build build -j4
```

Model choice: `tiny` (75 MB) is fast and sloppy, `base` (142 MB) is the sweet
spot, `small` (466 MB) is noticeably better with accents.

## Command reference

| Say / type | What happens |
|---|---|
| `call Chidi` | MacroDroid dials (or dialer opens pre-filled) |
| `text Ada saying I'm on my way` | SMS sent |
| `email the report to boss@work.com` | composed, queued, sent when online |
| `remind me to take my drugs at 9pm` | calendar reminder, 15 min block |
| `appointment with the dentist on tuesday at 11am` | calendar event, 1 hour |
| `set alarm for 5:45am` | Clock alarm |
| `set an alarm for 7am gym` | alarm labelled "gym" |
| `set a timer for 10 minutes` | countdown |
| `note buy milk` | appended to `notes.md` |
| `open vscode` / `go to youtube` | launches the app |
| `open google.com` | opens the URL in the browser |
| `go to code server` | opens a web shortcut from `apps.json` |
| `turn off wifi` | MacroDroid toggle (may prompt) |
| `what is the capital of Kenya` | answered by the local model |
| `--flush-email` | sends everything waiting in `outbox/` |
| `--say "text"` | speak it aloud, no action |
| `--speak` | speak the result of any command |
| `--voice=deep` | override the chosen voice for one command |

Every action is logged to `assistant.log` with the outcome, so you can audit
exactly what your assistant did on your behalf.

---

## Opening apps ("go to my VS Code")

Launching an app is fully offline and reliable — it's an Android intent, no AI
involved in the tap. What you say gets matched to a package name three ways:

1. **`apps.json`** — explicit aliases you write yourself (most reliable)
2. **web shortcuts** — anything that's really a URL, including code-server or
   VS Code running inside Termux
3. **fuzzy match** against what's installed (`pm list packages`)

```bash
python assistant.py --apps          # index the device and see what to say
```

```json
{
  "apps": { "code": "com.microsoft.vscode", "vs code": "com.microsoft.vscode" },
  "web":  { "code server": "http://127.0.0.1:8000" }
}
```

`open vscode` → launches `com.microsoft.vscode`. `go to code server` → opens the
URL. `open netflix` when it isn't installed → tells you so, it doesn't guess.

**What this does not do:** drive the app once it's open. "Open VS Code and start
a new Python file" needs to read and tap inside another app, which requires an
accessibility service and breaks every time the UI shifts. Launching is solid;
navigating inside is a different, much more fragile project.

## Honest limitations

- **The model is 3B.** Great at routing a command and short answers; it will be
  vague on hard questions. That's the trade for zero data cost.
- **No conversation memory.** Each command is independent.
- **Calendar is write-only** from Termux. It can create events; it can't read
  them back. Appointment *reminders* still work because MacroDroid reads the
  calendar on its own (MACROS.md, macro 5).
- **Wi-Fi/Bluetooth toggling is restricted by Android**, not by the AI. Expect
  prompts, especially on Android 12+.
- **Voice input is not a wake word.** You tap to talk. Always-on wake word
  detection offline needs a separate engine and will eat your battery.
- **Email password on disk.** An app password in `config.json` is a real risk if
  someone gets your unlocked phone. Revoke it the moment you stop using this.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "brain unreachable" | llama-server not running | Start it on port 8080 |
| Actions do nothing, no error | MacroDroid HTTP server off or on 8080 | Set it to 8090 |
| Macro fires but values are empty | Variables don't exist yet | Pre-create them (MACROS.md) |
| Reminder lands on the wrong day | Ambiguous phrasing | Say `tomorrow at 6pm`, not `at 6` |
| Calls just open the dialer | Call macro missing/permission | Grant CALL_PHONE, or accept one tap |
| Calendar event doesn't appear | Missing write permission | Grant Read + Write Calendar |
| Email never sends | No connection, or bad app password | `--flush-email` shows the SMTP error |
| Voice hears nothing | Termux:API mic permission | Grant it in Android settings |
