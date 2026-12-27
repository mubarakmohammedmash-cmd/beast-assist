# Beast Assist

An AI assistant that runs entirely on your Android phone. No cloud, no API keys,
no subscription — it calls people, sets alarms, books appointments, replies to
your messages, sends email when you get signal back, and answers questions.
Works in airplane mode, except for the things that physically can't.

Built for real Nigerian conditions: patchy data, power cuts, and phone plans
where every megabyte counts.

```
        you speak or type
                │
                ▼
   whisper.cpp (local)  ──►  assistant.py  ──►  local 3B model
                                │  rules first, model second
                                ▼
      ┌──────────────┬───────────────┬──────────────┬─────────────┐
      ▼              ▼               ▼              ▼             ▼
 Android intents  MacroDroid    email outbox    notes.md    app launch
 (alarm, timer,   (call, SMS,   (sends when                 (open any
  calendar)        calendar)     online again)                app/URL)
```

## Run it on a computer (localhost)

No Termux, no Android, no install — one file, standard library only:

```bash
bash web/start-web.sh     # one command: finds a model, starts it, serves :8000
python3 web/webui.py        # → http://localhost:8000
```

It reuses the same intent engine and the same deterministic time parser as the
phone app, so `remind me to check the pot in 20 minutes` behaves identically.
Reminders, notes, email queueing and links work with **no model at all**; only
questions need one:

```bash
llama-server -m ~/models/model.gguf -c 4096 --port 8080   # in another window
```

The header chip turns green when the model is detected. Full details, including
pointing a laptop at your phone's model over Wi-Fi, in
[web/README.md](web/README.md).

## What's in the repo

| Folder | What it is | Start here |
|---|---|---|
| `offline-assistant/` | The assistant itself: commands, voice in, voice out, app launching | [README](offline-assistant/README.md) |
| `offline-autoreply/` | Answers your WhatsApp/Telegram messages while you're away | [README](offline-autoreply/README.md) |
| `web/` | Same brain, in a browser tab — runs on any computer | [README](web/README.md) |
| `offline-runtime/` | One command that boots everything and keeps it alive | [README](offline-runtime/README.md) · [ONLINE.md](offline-runtime/ONLINE.md) |

## Install order

**Testing for the first time? Follow [TESTING.md](TESTING.md)** — it goes in
stages, and stage 1 needs no model and no downloads, so you see it working in
two minutes.

```bash
# 1. Termux, from F-Droid or GitHub releases — NOT the Play Store
pkg install llama-cpp python curl git

# 2. Put a model on the phone (3B Q4 for 8 GB RAM, 1.5B for 4-6 GB)
mkdir -p ~/models
curl -L -o ~/models/model.gguf \
  "https://huggingface.co/bartowski/Qwen2.5-3B-Instruct-GGUF/resolve/main/Qwen2.5-3B-Instruct-Q4_K_M.gguf"

# 3. Clone and configure
git clone https://github.com/mubarakmohammedmash-cmd/beast-assist.git
cd beast-assist
cp offline-assistant/contacts.example.json offline-assistant/contacts.json
cp offline-assistant/apps.example.json offline-assistant/apps.json
nano offline-runtime/config.env          # set MODEL= to your .gguf

# 4. Boot it
bash offline-runtime/start-all.sh --verify
```

Then, to make it yours:

```bash
cd offline-assistant
bash voice-picker.sh                       # choose how it sounds
python assistant.py "call Chidi" --yes
python assistant.py "remind me to take my drugs at 9pm" --speak
bash voice.sh                              # talk to it
```

Boot autostart, MacroDroid wiring, and the online sync are in the runtime docs.

## What it can do

| Say | Does |
|---|---|
| `call Chidi` | dials (or opens the dialer, one tap) |
| `text Ada saying I'm on my way` | sends SMS |
| `remind me to take my drugs at 9pm` | calendar reminder |
| `appointment with the dentist on tuesday at 11am` | calendar event |
| `set alarm for 5:45am` / `set a timer for 10 minutes` | Clock |
| `open vscode` / `go to youtube` | launches the app |
| `open google.com` | browser |
| `email the report to boss@work.com` | queued, sends itself when online |
| `note buy milk` | appends to `notes.md` |
| `what is the capital of Kenya` | answered locally |
| `--speak` on any of the above | says it out loud |
| `--say "hello"` | just talks |

## The honest limits

Being straight about this is part of the design, not a disclaimer bolted on:

- **Offline means offline.** Email and WhatsApp cannot be sent without a
  connection — there is no local trick around SMTP. Email is queued and sent
  automatically the moment a connection returns. Everything else works with the
  radio off.
- **A 3B model is a 3B model.** Fine at routing commands and short answers, vague
  on hard questions. That's the trade for zero data cost. A cloud model is
  optional and opt-in.
- **Time parsing is deterministic, not AI.** "At 7pm", "in 20 minutes", "on
  tuesday" are parsed with regex, because a small model being wrong about your
  6am alarm is unacceptable. The model handles the fuzzy parts only.
- **Calendar is write-only** from Termux. Reminders work (MacroDroid reads the
  calendar); "what's my next appointment?" does not.
- **Wi-Fi/Bluetooth toggling** is restricted by Android itself. No AI changes
  that.
- **No voice cloning.** The assistant speaks in a selectable voice; it does not
  imitate yours. That needs a GPU training pipeline, not a phone.
- **Launching an app works; driving it does not.** No screen-reading automation.

## Privacy

- Inference happens on the device. Nothing is logged to anyone.
- The auto-replier **never** uses the cloud, even if the online brain is on —
  other people's messages stay on your phone.
- The one credential is your SMTP App Password, stored in
  `offline-assistant/config.json` for sending queued mail. See below.

**If you fill in SMTP credentials**, stop git from tracking that file:

```bash
git update-index --assume-unchanged offline-assistant/config.json
chmod 600 offline-assistant/config.json
```

## Requirements

- Android 8+ (64-bit arm64), Termux from F-Droid
- 8 GB RAM for a 3B model; 4–6 GB works with 1.5B
- ~3 GB storage for the model, more for whisper
- No root, no Google services, no account

## Licence

No licence file yet — it's your code, add one when you decide how you want to
share it. (MIT is the usual choice for something like this.)

## The live browser build

`live/index.html` is a single self-contained page — the same rules engine, ported to
JavaScript, no server needed. Open it directly, or use the hosted copy:

    https://beast-assist-mubarakmohammedmash-4634.vercel.app

`live/engine.js` holds the port of `rule_intent` / `parse_when` / `strip_time` /
`tidy_title`; `live/build.py` inlines it into `live/index.html`. The port is checked
against the Python original on 20 phrases (times, spans, titles and intents all match).

What the browser build can and cannot do:

| | phone/PC app | browser build |
|---|---|---|
| reminders, timers, alarms, notes | yes | yes (kept in browser storage) |
| open a site | launches the app | opens the URL / searches |
| call, SMS | dials, sends | `tel:` / `sms:` link |
| email | real SMTP or Gmail | queued + `mailto:` link |
| questions | local model | only if you connect one under "Brain" |
