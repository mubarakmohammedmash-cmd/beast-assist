# Beast Assist — web UI (run it on your phone or computer)

Same Beast Assist, in a browser tab instead of a terminal. No dependencies, no
build step, no internet, no account. It runs *on the device you're holding*.

## The one command

```bash
bash start-web.sh
```

Then open **http://localhost:8000** in the browser — on the phone itself, or on
any computer. No token, no laptop, no network.

The script finds a model if you have one, starts `llama-server` for you, waits
until it answers, and prints both the `localhost` link and your LAN link. If no
model is found it says so and starts the UI anyway.

Stop with Ctrl-C; `kill $(cat llama-web.pid)` stops the model too.

## The manual way

```bash
python3 webui.py          # → http://localhost:8000
```

```bash
PORT=9000 python3 webui.py                       # different port
MODEL_URL=http://192.168.1.50:8080/v1 python3 webui.py   # remote model
```

## What works without a model

Most of it. The intent engine is the *same code* as the phone app —
`offline-assistant/assistant.py` — so identical grammar, identical deterministic
time parsing. The actions are adapted to a desktop.

| Command | What happens on a computer |
|---|---|
| `remind me to check the pot in 20 minutes` | in-page reminder + browser notification |
| `appointment with the dentist on tuesday at 11am` | reminder on the right weekday |
| `note buy milk` | appends to `web/notes.md` |
| `email the report to you@example.com` | queued in `web/outbox/` |
| `open google.com` | clickable link |
| `call 08031234567` | `tel:` link |
| `what is a sinking fund` | **needs a model** — see below |

Same design rule as the phone: rules first, model second. That's why only the
last row needs an LLM.

## Connecting a model

Any OpenAI-compatible server works. The obvious one is llama.cpp, and this is
exactly what runs on the phone:

```bash
# on this computer
llama-server -m ~/models/model.gguf -c 4096 --port 8080

# then
python3 webui.py
```

The header chip goes from red `no model` to green with the model name. Nothing
else to configure — the UI checks `/v1/models` every 5 seconds.

### Use your phone's model instead

Your phone already runs one (see `offline-runtime/`). Point the computer at it
over Wi-Fi and the laptop becomes a thin client:

```bash
# on the phone, in Termux:
llama-server -m ~/models/model.gguf -c 4096 --host 0.0.0.0 --port 8080 --api-key SECRET

# on the computer:
MODEL_URL=http://192.168.1.50:8080/v1 python3 webui.py
```

Only do this on a network you trust, and keep `--api-key` on. Note the UI doesn't
send the key yet — if you enable one, add it in `ask_model()`.

## Voice

There's a **Voice card** right under the input box, and it's on by default.

- **Speak replies** — every answer is read aloud. Your choice is remembered.
- **Voice dropdown** — every voice pack installed on the device. On Android
  that's Google TTS, which ships several.
- **Presets** — Calm, Bright, Deep, Brisk. Same four characters as the phone
  build, mapped to rate + pitch.
- **test voice** — hears it before you commit.
- **🔊 on any line** — replay that one answer.

Speaking is **fully offline**: it's the device's own text-to-speech engine. Beast
Assist generates no audio itself and uploads nothing.

### The mic button needs internet

🎤 fills the box by voice, but Chrome transcribes through Google's servers, so it
fails offline and inside the sandboxed preview. It fails loudly with that exact
message rather than pretending. Typing never needs a network.

If a browser has no `speechSynthesis` at all (rare, mostly old embedded
webviews), the chip reads **voice off** and the card stays inert — everything
else keeps working.

## Files it creates

```
web/state.json     reminders + recent activity  (gitignored)
web/notes.md       your notes                    (gitignored)
web/outbox/        queued email                  (gitignored)
```

Delete any of them freely — it recreates what it needs.

## Why the UI runs on port 8000 and binds 0.0.0.0

`0.0.0.0` so you can reach it from another device on your LAN, e.g. your phone's
browser at `http://<laptop-ip>:8000`. There's no authentication, so **don't
expose it to the internet** — no port forwarding, no tunnels. It's a LAN tool.

## Differences from the phone version

| | Phone (`offline-assistant/`) | Web (`web/`) |
|---|---|---|
| Alarms | real Android Clock intents | in-page reminders |
| Calls/SMS | MacroDroid sends them | `tel:` links only |
| App launching | launches any installed app | URLs only |
| Voice input | whisper.cpp on device | browser mic not wired up |
| Voice output | Android TTS / Piper | OS voices via browser |
| Email | queued, sent by online-sync | queued only |

The phone version is the real assistant. This exists so you can test and use the
same brain at a desk, and so the project is usable by someone who doesn't want
to install Termux.
