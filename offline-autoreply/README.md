# Beast Assist — auto-reply

A local model that answers your incoming messages for you. No cloud, no API key,
no company in the loop, works in airplane mode with Wi-Fi off.

You say "answer message" — this is that, done properly.

---

## What it actually does

```
 WhatsApp / Telegram notification arrives
              │
              ▼
 ┌─────────────────────────┐
 │  MacroDroid (on phone)  │   reads the notification text
 └───────────┬─────────────┘
             │ HTTP POST to 127.0.0.1:8077   (stays inside the phone)
             ▼
 ┌─────────────────────────┐
 │  reply_server.py        │   your rules live here: quiet hours, who gets
 │  (Termux, Python)       │   answered, rate limits, scam blocking
 └───────────┬─────────────┘
             │ asks for a draft
             ▼
 ┌─────────────────────────┐
 │  llama-server + 3B model│   the actual AI, running on your CPU
 │  (Termux, llama.cpp)    │
 └───────────┬─────────────┘
             │ plain-text reply back up the chain
             ▼
 MacroDroid "Notification Reply" → message sent inside WhatsApp
```

Total hardware needed: your phone. Nothing else.

**What this is not:** a general "do anything on my phone" agent. It reads one
notification and writes one reply. That is the part a small local model is
actually good at, and it is the part that saves you real time every day.

---

> **Shortcut:** once everything below is set up once, you never repeat it —
> `bash ~/offline-runtime/start-all.sh` boots the model and this brain together,
> with a supervisor that restarts them when Android kills them. See
> `offline-runtime/README.md`.

## Part 1 — Put a model on the phone

**Get Termux from F-Droid or the Termux GitHub releases, not the Play Store.**
The Play Store build is an old experimental branch and will waste your evening.

```bash
pkg update && pkg upgrade -y
pkg install llama-cpp python curl
```

`llama-cpp` ships prebuilt `llama-cli` and `llama-server`. No compiling needed.

### Pick a model by your phone's RAM

Check what you actually have free first:

```bash
free -h     # look at "available", not "free"
```

Android itself eats 3–4 GB, so the GGUF file plus ~1 GB of context has to fit in
what's left. Stick to **Q4_K_M** quantisation.

| Phone RAM | Model to use | File size |
|---|---|---|
| 4–6 GB | Qwen 2.5 1.5B, Gemma 3 1B | ~1 GB |
| **8 GB** | **Qwen 2.5 3B or Llama 3.2 3B** | **~2 GB** |
| 12 GB+ | Qwen 2.5 7B, Gemma 3 4B | ~4.5 GB |

3B is the sweet spot for this job. Drafting "yeah I'm around, what's up?" does
not need a genius.

Grab it (any GGUF repo on Hugging Face works):

```bash
mkdir -p ~/models
curl -L -o ~/models/model.gguf \
  "https://huggingface.co/bartowski/Qwen2.5-3B-Instruct-GGUF/resolve/main/Qwen2.5-3B-Instruct-Q4_K_M.gguf"
```

Test it before wiring anything up:

```bash
llama-cli -m ~/models/model.gguf -c 4096 -p "Say hello in one short sentence."
```

If Termux closes mid-answer, you are out of RAM — drop to the 1.5B model or
lower `-c 2048`. That is the single most common problem and it looks like a crash.

---

## Part 2 — Set up the brain

Copy `reply_server.py`, `persona.md` and `config.json` into `~/offline-autoreply/`
in Termux, then run the stack:

```bash
cp start.sh ~/offline-autoreply/ 2>/dev/null
cd ~/offline-autoreply
bash start.sh
```

It waits for the model to load, starts the brain, and tells you when it's ready.
Test it:

```bash
curl -X POST http://127.0.0.1:8077/reply -d 'text=are you around&sender=Chidi'
```

### Why there's a `reply_server.py` in the middle

llama-server returns JSON. Parsing that inside a MacroDroid macro is fragile.
This wrapper returns **plain text** — the exact message to send — so your macro
never has to touch JSON. It also enforces:

| Rule | Default | Why |
|---|---|---|
| Quiet hours | 23:00–07:00 → silence | don't auto-reply at 2am to a stranger |
| Blocked topics | OTP, PIN, password, account number, transfer, links | **never** let a model answer these |
| Per-sender cooldown | 90 s | stops two bots talking in a loop |
| Hourly cap | 30 replies | a runaway loop can't spam 400 people |
| Length cap | 220 chars | keeps it chat-shaped |
| `SKIP` handling | model can decline | silence beats a wrong reply |

The blocked-topics list matters more than it looks. "Send me the OTP" and "what's
your account number" are the two most common WhatsApp fraud openers, and an
eager auto-replier is exactly what a scammer wants to find on the other end.
Those messages get **silently dropped** so you handle them yourself.

Edit `config.json` to taste. `allowed_senders` is the one to use: put five names
in there and the bot only ever answers those five people.

### Persona

`persona.md` is the system prompt. It ships tuned to be boring on purpose —
short, never invents times or prices, replies in Pidgin if the sender writes
Pidgin, and bails out with `SKIP` on anything remotely serious. Read it and
adjust the voice to sound like you.

---

## Part 3 — Wire up MacroDroid

Install **MacroDroid** from the Play Store. Grant it **Notification access**
(the macro can't read messages without it) and set its battery usage to
**Unrestricted**.

Create a new macro:

### Trigger
`Device Events → Notification → Notification Received`
- **Select Application:** WhatsApp (add a second trigger for Telegram if you want)
- **Text Content:** Any
- Tick **Exclude ongoing notifications**

### Action 1 — HTTP Request
`Web Interactions → HTTP Request`
- **Method:** POST
- **URL:** `http://127.0.0.1:8077/reply?sender={not_title}`
- **Content Body** tab → body: `{notification}`
- **Content type:** `text/plain`
- **Tick "Block next actions until complete"** ← critical, without it the macro
  races ahead and reads an empty variable
- Scroll to **Response** → **Save HTTP response in string variable** → create a
  **local** variable called `aireply`

> Sending the message as a **raw text body** rather than JSON is deliberate.
> A message containing `"` or `&` would corrupt a JSON body and you'd get
> garbage replies on exactly the messages people quote each other in.

### Action 2 — Send it
`Notification → Notification Reply`
- **Which notification:** Incoming Notification (the trigger's own)
- **Reply text:** `{v=aireply}`

### Action 3 — guard (don't skip this)
Add an `If` condition around Action 2: **If `{v=aireply}` is not empty**.
When the brain decides to stay silent, it returns an empty body — this stops
WhatsApp receiving a blank message.

### Kill switch
Add a **global variable** `ai_on` (boolean, starts `false`), then a macro
**Constraint**: `Variables → Global Variable → ai_on = true`. Flip it off when
you want your phone back.

Test it: have someone message you. Watch `~/offline-autoreply/replies.log` in
Termux — every decision is logged with the reason for silence.

---

## Part 4 — Keep it alive

This is where most setups quietly die. Android will happily kill Termux.

1. **Wakelock** — `start.sh` calls `termux-wake-lock`. Keep a Termux session
   open (it can be in the background).
2. **Battery** — Settings → Apps → Termux → Battery → **Unrestricted**.
   Same for MacroDroid.
3. **Autostart after reboot:**
   ```bash
   pkg install termux-boot
   mkdir -p ~/.termux/boot
   cat > ~/.termux/boot/autoreply <<'EOF'
   #!/data/data/com.termux/files/usr/bin/sh
   termux-wake-lock
   bash ~/offline-autoreply/start.sh
   EOF
   chmod +x ~/.termux/boot/autoreply
   ```
   Then open **Termux:Boot** once so Android registers it.
4. **If it silently stops replying**, it's almost always the model process being
   killed for RAM. Check `llama.log`, and go one model size down.

Port note: llama-server runs on `8080` and MacroDroid's own *HTTP Server trigger*
also defaults to `8080`. If you ever enable that trigger, change MacroDroid's
port to `8090` in its settings.

---

## Part 5 — SMS, the bulletproof version

If you want reliability over everything, do SMS instead of WhatsApp. No
notification quirks, no direct-reply requirement — Android lets an app send SMS
directly.

Same brain, different macro:
- **Trigger:** `Messaging → SMS Received`
- **Action 1:** the same HTTP Request, but `sender={sms_sender}` and
  `{sms_message}` as the body
- **Action 2:** `Messaging → Send SMS` → to `{sms_sender}`, text `{v=aireply}`

This path works on 100% of Android versions. WhatsApp notification reply needs
the notification to expose a direct-reply action — it does for WhatsApp and
Telegram, and MacroDroid will log "This notification does not support the
ability to reply" if some other app doesn't.

---

## Part 6 — If you want it smarter (your PC)

A 3B model is fine at "are you around" and shaky at anything wordier. Your
8 GB PC can run a 7B–8B model, which is a real step up.

1. On the PC, install llama.cpp and run:
   ```
   llama-server -m qwen2.5-7b-instruct-q4_k_m.gguf -c 4096 --host 0.0.0.0 --port 8080 --api-key SECRET
   ```
2. Point the phone at it — edit `config.json`:
   ```json
   "upstream": "http://192.168.1.50:8080/v1/chat/completions"
   ```
   (add the `Authorization: Bearer SECRET` header if you set `--api-key`)
3. Only works when the phone is on the same Wi-Fi. **Do not port-forward this
   to the internet.** The phone keeps its own 3B model as the fallback so it
   still works when you leave the house.

That's the honest "offline but smart" answer: LAN-local, not internet.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No replies at all | MacroDroid lacks notification access | Re-grant it; check the system log |
| Replies are empty | Brain returned nothing | Read `replies.log` — it names the exact reason |
| "does not support the ability to reply" | That app's notification has no reply action | Use the SMS route or a different app |
| Termux dies mid-answer | Out of RAM | Smaller model, lower `-c` |
| First reply after idle is slow | Model was swapped out of RAM | Expected on 8 GB; it reloads |
| Replies stop after a while | Android killed Termux | Battery → Unrestricted, termux-boot |
| Garbage/looping replies | Context too small or model too dumb | Raise `-c 4096`, use a better 3B |
| Everything silent | Quiet hours | Check `config.json` |

---

## Honest limitations

- It answers **notifications**, so it only sees what fits in one — long messages
  are truncated by Android.
- It can't see conversation history. Each reply is judged on one message.
- It will occasionally say something slightly off. That's why quiet hours, the
  sender allowlist and the blocked-topics list exist: it's built to fail toward
  *silence*, not toward a wrong message.
- Group chats: every group message triggers it. Either add group names to
  `blocked_patterns`, or use `allowed_senders` to restrict to individuals.
- Battery: a 3B model responding to a few messages a day is unnoticeable. Give
  it 200 messages a day and it will be.
