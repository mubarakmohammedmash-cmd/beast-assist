# Testing Beast Assist

Test it in stages, in this order. Each stage gives you a working thing before you
start the next one — so when something breaks you know exactly which layer it's
in. Debugging four layers at once is how people give up on projects like this.

**Do not start with voice or MacroDroid.** Start with stage 1, which needs no
model, no downloads, and takes two minutes.

---

## Stage 0 — Get it on the phone (5 min)

**Termux must come from F-Droid or the Termux GitHub releases — never the Play
Store.** The Play Store build is an old experimental branch and the packages
won't behave.

```bash
pkg update && pkg upgrade -y
pkg install -y python curl git
git clone https://github.com/mubarakmohammedmash-cmd/beast-assist.git
cd beast-assist
chmod +x offline-*/**.sh offline-*/**.py
```

Checkpoint:

```bash
ls
# you should see: README.md  TESTING.md  offline-assistant  offline-autoreply  offline-runtime
```

---

## Stage 1 — Prove the plumbing works, with no model (2 min)

Three commands that need **no AI, no model, no downloads**. If these work, the
phone can be driven. This is the fastest way to see Beast Assist actually do
something.

```bash
cd offline-assistant
python assistant.py "set alarm for 6:30am"
python assistant.py "open vscode"
python assistant.py "note buy milk"
```

Expected:

```
OK  [alarm] Alarm for 06:30 sent to the Clock app (Alarm)
OK  [open] Opened com.microsoft.vscode
OK  [note] Noted: buy milk
```

And your phone's Clock app now has a 6:30 alarm, and VS Code (or whichever app
matched) opened.

**These three work because they don't need a language model** — alarms and app
launching are Android intents, notes are a text file. Rules, not inference.

If `open vscode` fails, index the apps first:

```bash
python assistant.py --apps
```

That prints what's installed so you can see exactly what to say.

> If you see `ERR ... The local model isn't running` — that's the correct answer
> for a *question* like `what is 2+2`, because questions need the model (stage 2).
> Alarms, apps and notes don't.

Checkpoint: `cat notes.md` — your note is there.

---

## Stage 2 — The brain (15–30 min, one big download)

Do this on Wi-Fi. The model is ~2 GB.

### 2a. Check you have room

```bash
free -h
```

Look at **available**, not free. Android eats 3–4 GB on its own.

| Available RAM | Model to use |
|---|---|
| 4–6 GB | Qwen 2.5 1.5B (~1 GB) |
| 8 GB | **Qwen 2.5 3B (~2 GB)** ← the sweet spot |
| 12 GB+ | Qwen 2.5 7B (~4.5 GB) |

### 2b. Install the runtime and fetch the model

```bash
pkg install -y llama-cpp
mkdir -p ~/models
curl -L -o ~/models/model.gguf \
  "https://huggingface.co/bartowski/Qwen2.5-3B-Instruct-GGUF/resolve/main/Qwen2.5-3B-Instruct-Q4_K_M.gguf"
```

### 2c. Test the model on its own first

**Before wiring anything up**, confirm the model runs:

```bash
llama-cli -m ~/models/model.gguf -c 4096 -p "Say hello in one short sentence."
```

- You get a sentence back → good, continue.
- Termux closes mid-answer → out of RAM. Use the 1.5B model, or `-c 2048`.
- Very slow or the phone gets hot → normal on first load; it improves.

### 2d. Point Beast Assist at it and boot everything

```bash
nano offline-runtime/config.env        # set MODEL="$HOME/models/model.gguf"
bash offline-runtime/start-all.sh --verify
```

`--verify` does a live round-trip through the model. Expected:

```
 ok  model: model.gguf (1893 MB, ctx 4096, 4 threads)
 ok  RAM: 4210 MB available, need ~2893 MB
 ok  model ready (12s)
 ok  auto-replier brain on 127.0.0.1:8077
==> live round-trip through the model
 ok  model replied: ready
 ok  online-sync watching for connectivity
==> supervising — Ctrl-C to stop everything
```

Leave that running. Open a **second Termux session** (swipe from the left edge →
New session) for the next step.

### 2e. Ask it something

```bash
cd beast-assist/offline-assistant
python assistant.py "what is the capital of Kenya"
```

Expected: `OK  [chat] Kenya's capital is Nairobi.   [via local]`

Checkpoint:

```bash
bash offline-runtime/status.sh
```

Green dots on model, auto-reply, online-sync, supervisor.

**Now everything works, just not out loud yet.**

---

## Stage 3 — The voice (5 min)

```bash
pkg install -y termux-api
```

Also install the **Termux:API** app from F-Droid (separate app, required — the
package alone does nothing).

```bash
cd offline-assistant
bash voice-picker.sh            # plays all four voices, then asks which you want
```

Listen, type `calm` / `bright` / `deep` / `brisk`, done.

```bash
python assistant.py --say "Beast Assist is online"
python assistant.py "remind me to take my drugs at 9pm" --speak
```

Expected: you hear it. The reminder should be spoken as *"Reminder at ... 9 pm:
Take my drugs"* — times are converted to speech, not read as `21:00`.

If you hear nothing: check Termux:API has Microphone/audio permission, and that
your phone's TTS engine has English data installed (Android Settings → System →
Languages → Text-to-speech output).

---

## Stage 4 — Talking to it (15 min build)

This is the optional one, and the most involved, because it compiles on the phone.

```bash
pkg install -y ffmpeg git cmake clang
cd ~ && git clone --depth 1 https://github.com/ggml-org/whisper.cpp
cd whisper.cpp
bash ./models/download-ggml-model.sh base      # ~142 MB
cmake -S . -B build -DGGML_NO_OPENMP=ON && cmake --build build -j4
```

Test transcription alone first:

```bash
cd ~/whisper.cpp
termux-microphone-record -f test.wav -l 6
# speak, wait 6 seconds, then:
ffmpeg -y -loglevel error -i test.wav -ar 16000 -ac 1 t16.wav
./build/bin/whisper-cli -m models/ggml-base.bin -f t16.wav -l en -nt -np
```

You should see your words as text. If that works, the full loop will:

```bash
cd ~/beast-assist/offline-assistant
bash voice.sh --speak
```

Say *"open vscode"* or *"remind me to call Ada at 4pm"*. It hears, acts, and
answers out loud.

---

## Stage 5 — Make it survive (5 min)

Otherwise Android kills it overnight and you'll think it's broken.

1. Termux → Settings → Apps → Termux → Battery → **Unrestricted** (same for
   MacroDroid later).
2. `bash offline-runtime/install-boot.sh`
3. Install **Termux:Boot** from F-Droid and **open it once** so Android registers
   the hook.
4. Reboot. Wait 60 seconds. Then:

```bash
bash offline-runtime/status.sh
```

Everything green after a reboot = it's a real system now.

---

## Stage 6 — Calls and SMS (10 min, optional)

Open `offline-assistant/MACROS.md` and follow it. Key points people miss:

- Set MacroDroid's HTTP server to port **8090** (it defaults to 8080, which the
  model already owns — that clash is the #1 cause of "nothing happens").
- Pre-create the eight variables by hand; MacroDroid silently drops HTTP values
  for variables that don't exist.

Test each macro by hand before involving Beast Assist:

```bash
curl "http://127.0.0.1:8090/assistant/alarm?hour=6&minute=30&label=test"
```

Then:

```bash
python assistant.py "call Chidi" --yes
```

---

## Stage 7 — Email that sends itself (5 min)

Put your SMTP details in `offline-assistant/config.json` (Gmail needs an **App
Password**, not your account password).

```bash
cd offline-assistant
python assistant.py "email the report to yourself@gmail.com"
python3 ../offline-runtime/online-sync.py --status
```

You should see `email outbox : 1 waiting`. Now either wait — the sync daemon
sends it within ~20 s if you're online — or force it:

```bash
python3 ../offline-runtime/online-sync.py --once
```

Then check your inbox.

**The real test:** turn on airplane mode, queue an email, turn airplane mode off,
don't touch anything. It should send itself and you should get a notification.

---

## The 60-second health check

Any time you think it's broken:

```bash
bash offline-runtime/status.sh
```

```
Beast Assist  Sun 27 Dec 05:12

 ● model :8080            healthy (pid 4312)
 ● auto-reply :8077       healthy (pid 4331)
 ● online-sync            pid 4340
 ● supervisor             pid 4300
 ● MacroDroid :8090       answering

network + queue
 connectivity : ONLINE
 email outbox : 0 waiting
```

---

## What to check when it fails

| Symptom | Where the problem is | Fix |
|---|---|---|
| `set alarm` works, questions don't | Model not running | `start-all.sh`; check `logs/llama.log` |
| `open vscode` fails | App name unknown | `python assistant.py --apps` |
| Model dies on load | Out of RAM | Smaller model, or `CTX=2048` |
| Everything dies overnight | Android froze Termux | Battery → Unrestricted; Termux:Boot |
| Voice command hears nothing | Whisper or mic | Test the whisper one-liner in stage 4 |
| No speech output | Termux:API or TTS data | Stage 3 permissions checklist |
| MacroDroid actions do nothing | Port or variables | Port **8090**; pre-create variables |
| Email never sends | SMTP or probe | `online-sync.py --status` shows the last error |
| Alarm booked for the wrong day | Ambiguous phrasing | Say `tomorrow at 6pm`, not `at 6` |

Logs live in `offline-runtime/logs/`: `runtime.log` (decisions), `llama.log`
(model), `reply_server.log`, `online.log` (sync).

---

## If you get stuck

Send me these three things and I can usually pinpoint it:

```bash
bash offline-runtime/status.sh
tail -20 offline-runtime/logs/runtime.log
free -h
```

That tells me what's running, what failed and why, and whether the model
physically fits on your phone.
