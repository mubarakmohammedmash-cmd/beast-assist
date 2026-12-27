# Beast Assist — the online half

The stack is offline-first, not offline-only. Some work is physically impossible
without a network — SMTP most obviously — so it queues, and the moment a
connection appears it completes on its own. No remembering to run anything.

There are two separate things here, and it's worth keeping them straight:

| | What it does | Default |
|---|---|---|
| **Task sync** (`online-sync.py`) | Sends queued email and webhooks when connectivity returns | **on** |
| **Online brain** (`assistant.py`) | Uses a much stronger cloud model when online, local model when not | **off** |

Task sync is safe to leave on forever — it only does what you already told it to
do. The online brain is opt-in, because it means your commands leave the phone.

---

## 1. Task sync (automatic)

`start-all.sh` already runs it. Nothing to configure beyond SMTP credentials.

```bash
# is it working?
python3 online-sync.py --status

connectivity : ONLINE
email outbox : 2 waiting  (/home/user/offline-assistant/outbox)
  - ada@example.com  attempts=0
```

### What it watches

| Queue | Where | Written by |
|---|---|---|
| Email | `../offline-assistant/outbox/*.json` | `assistant.py "email ..."` |
| Anything else | `./deferred/*.json` | `online-sync.py --add-webhook URL` |

### The behaviour that matters

- **Connectivity is probed, not assumed.** A TCP handshake to `ONLINE_PROBE`
  hosts (default `1.1.1.1:53`, `smtp.gmail.com:587`). No data is sent, so the
  probe costs nothing and reveals nothing. Point it at your SMTP host so
  "online" means *mail can actually go out*, not just "there is a signal".
- **It drains the instant the probe flips.** Not on the next scheduled sweep —
  the transition itself triggers the drain. (The first version only *notified*
  on reconnect and waited up to two minutes for the next rescan, which is a
  useless kind of correct.)
- **Failures back off.** 2 min, 4, 8, 16, 32, capped at an hour, so a flaky
  connection doesn't burn every retry in the first minute.
- **A poison item can't wedge the queue.** After `ONLINE_MAX_ATTEMPTS` (default
  5) the item is moved to `outbox/failed/` and the rest proceed. You get a
  notification telling you how many sent, failed, and are still waiting.
- **Nothing is ever sent twice.** An item is deleted only after the send returns
  successfully.

### Verifying it yourself

```bash
# queue something while pretending to be offline
ONLINE_PROBE=127.0.0.1:9 python3 online-sync.py --once     # "still offline"

# now with a reachable probe
ONLINE_PROBE=smtp.gmail.com:587 python3 online-sync.py --once
```

The full offline→online transition is what the daemon does on its own: queue
while the probe fails, start the connection, watch the queue empty and the
notification arrive.

### Deferred webhooks

Anything else that needs a network, queued the same way:

```bash
python3 online-sync.py --add-webhook https://example.com/hook        # empty payload
python3 online-sync.py --add-webhook https://example.com/hook payload.json
python3 online-sync.py --once        # try now
```

Useful for "when I get signal, ping my server that the report went out", or
pushing a note into a Notion/Sheets endpoint while you were out of coverage.

### SMTP settings

In `../offline-assistant/config.json`:

```json
"smtp": {
  "host": "smtp.gmail.com",
  "port": 587,
  "security": "starttls",
  "user": "you@gmail.com",
  "password": "APP PASSWORD, not your account password",
  "from": "you@gmail.com"
}
```

`security` is `starttls` (port 587), `ssl` (465), or `none` for a local relay.
Gmail needs an App Password — normal passwords are refused.

---

## 2. Online brain (optional, opt-in)

When you have signal, send the *assistant's* requests to a real frontier-ish
model and keep the 3B for offline. When the cloud fails — no route, bad key,
rate limit, timeout — it falls back to local silently rather than leaving you
with nothing.

In `../offline-assistant/config.json`:

```json
"prefer_online": true,
"upstream_online": "https://api.groq.com/openai/v1/chat/completions",
"online_model": "llama-3.3-70b-versatile",
"online_api_key": "gsk_...",
"online_probe": ["1.1.1.1:53", "api.groq.com:443"]
```

Anything OpenAI-compatible works: Groq, OpenRouter, Together, Cerebras, a
self-hosted vLLM. Then:

```bash
python assistant.py "explain what a sinking fund is"      # cloud if online
python assistant.py "explain what a sinking fund is" --offline   # force local
python assistant.py "explain what a sinking fund is" --online    # force cloud
```

The answer line tells you which brain answered:

```
OK  [chat] A sinking fund is money set aside monthly...   [via online]
OK  [chat] A sinking fund is money you put aside...       [via local]
```

### What deliberately does NOT go to the cloud

Only `assistant.py` consults the cloud setting. **The auto-replier never does.**
Your friends' WhatsApp messages stay on the phone no matter what, because
quietly forwarding other people's private messages to a third-party API is not
a trade anyone consciously agreed to.

---

## Honest limits

- **Online means connected, not fast.** The probe says "a socket opened", not
  "there's real bandwidth". A captive-portal Wi-Fi will pass the probe and then
  fail the SMTP handshake — which is handled (items stay queued, retried later),
  just not instantly.
- **No offline queue for WhatsApp.** It needs data to deliver, full stop.
- **Email password sits on disk.** `chmod 600 config.json`, and revoke the App
  Password when you stop using this.
- **The queue is plain JSON on your phone.** Anyone with the unlocked device can
  read unsent drafts. That's the price of offline composition.
- **Sync only handles email and webhooks.** Calls, SMS, alarms and calendar
  events never needed a network, so they aren't queued at all.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Queue never drains | Probe says offline | `python3 online-sync.py --status`; set `ONLINE_PROBE` to your SMTP host |
| "no SMTP credentials" | config incomplete | Fill `smtp.user` + App Password |
| Items in `outbox/failed/` | Gave up after 5 tries | Read `last_error` in the file, fix, move it back |
| Sent twice | Shouldn't happen | Check `outbox/failed/` isn't being re-queued by hand |
| Cloud never used | No key, or `prefer_online` false | Key comes from config or `OPENAI_API_KEY` |
| Cloud used for everything | Probe too eager | Point `online_probe` at a host you actually need |
