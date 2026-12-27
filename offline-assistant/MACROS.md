# MacroDroid setup for the offline assistant

The assistant can drive four things through MacroDroid. Everything else
(alarms, timers, notes, email queue, answering questions) needs **no macro at
all** — it works out of the box.

## First: turn on the HTTP server and fix the port

1. MacroDroid → menu → **Settings** → scroll to **HTTP Server Settings**
2. Set the port to **8090**

> Why 8090: llama-server already owns 8080, and MacroDroid's HTTP server
> defaults to 8080. Two services on one port is the single most common cause of
> "nothing happens" in setups like this.

3. Enable the HTTP server. It's for the local network only — keep it that way.

## Then: create these variables

MacroDroid **will not create variables from an HTTP request** — they must
already exist or the values are silently dropped. Create each as a **global**
string variable (MacroDroid → Variables → add):

```
target   message   title   offset   duration   label   setting   state
```

`offset` and `duration` can be strings; the values arrive as text.

---

## Macro 1 — `assistant/call`

**Trigger:** `Connectivity → HTTP Server Request` → Path: `assistant/call`

**Action:** Phone → **Call** (or, if your build labels it differently:
`Send Intent`, action `android.intent.action.CALL`, data URI `tel:{target}`)

- Requires the **CALL_PHONE** permission. Grant it when MacroDroid asks.
- If you'd rather it never dials on its own, skip this macro entirely: the
  assistant falls back to opening the dialer pre-filled and you tap call.

---

## Macro 2 — `assistant/sms`

**Trigger:** `HTTP Server Request` → Path: `assistant/sms`
In the trigger settings, set **Save body to string variable** → `message`
(the assistant sends the SMS text as a raw POST body)

**Action:** Messaging → **Send SMS**
- Number: `{v=target}`
- Message: `{v=message}`

---

## Macro 3 — `assistant/calendar`

**Trigger:** `HTTP Server Request` → Path: `assistant/calendar`

**Action:** Calendar → **Add Event**
- Title: `{v=title}`
- **Event time:** *Relative time* → minutes → `{v=offset}`
- **Duration:** `{v=duration}` minutes
- **Display notification in advance:** 0

This writes straight to the calendar provider — no UI, no confirmation screen,
and it appears in whatever account the calendar belongs to. Needs **Read
Calendar** and **Write Calendar** permissions.

> The assistant passes `offset` as minutes from now, so there is no date maths
> happening inside MacroDroid and no timezone surprises. "On tuesday at 11am"
> becomes offset=3252 and the calendar does the rest.

---

## Macro 4 — `assistant/toggle` (optional)

**Trigger:** `HTTP Server Request` → Path: `assistant/toggle`

**Actions** wrapped in `If` clauses:
- `If {v=setting} = wifi` → System → **WiFi** → `{v=state}`
- `If {v=setting} = bluetooth` → System → **Bluetooth** → `{v=state}`
- `If {v=setting} = dnd` → Volume → **Priority Mode / Do Not Disturb** → on/off

Reality check: since Android 10, ordinary apps cannot silently switch Wi-Fi.
Expect a system confirmation prompt on some versions. Bluetooth toggling needs
the `BLUETOOTH_CONNECT` permission on Android 12+. DND works if you grant
MacroDroid DND access. This is the one place Android genuinely fights you, and
no amount of AI changes that — it's an OS security boundary, not a model limit.

---

## Macro 5 — appointment reminders (this is the "remind me" part that reads your calendar)

This one is pure MacroDroid, no AI involved, and it's the most reliable piece of
the whole system.

**Trigger:** `Date/Time → Calendar Event`
- **Event starts**, **Check in advance** ticked → `30 minutes`
- Calendar: whichever one your appointments live in
- Availability: Any
- **Use alarm:** ticked *(needed or it may fire late when the phone is idle)*

**Action:** Notification → **Display Notification**
- Title: `Appointment soon`
- Text: `{calendar_title} at {calendar_start_time}`

Make two more copies at 10 minutes and 2 hours before, or use one macro with
three triggers. This is exactly how you "get reminded of an appointment" —
offline, from your own calendar database.

**What this can't do:** answer "what's my next appointment?" out loud. Termux has
no calendar permission, and MacroDroid's calendar trigger only fires *at* event
boundaries — it can't enumerate your calendar on demand. If you want that
question answered, it needs a real Android app with READ_CALENDAR. Being honest
about this is better than shipping something that silently returns nothing.

---

## Testing each macro without the AI

Every macro can be fired by hand, which is how you should debug it:

```bash
curl "http://127.0.0.1:8090/assistant/alarm?hour=6&minute=30&label=test"
curl "http://127.0.0.1:8090/assistant/calendar?title=Test&offset=60&duration=30"
curl -X POST "http://127.0.0.1:8090/assistant/sms?target=%2B2348012345678" -d "test message"
```

Then check MacroDroid's **System Log** — it names the exact reason a macro didn't
run, including which constraint blocked it.

---

## Email, for completeness

The assistant queues email in Termux and sends it over SMTP when you're back
online, because that's the only honest way to do it (see README). If you'd
rather have MacroDroid handle it, it has its own **Send Email** action that
supports a Gmail account or any SMTP server — but it needs a live connection at
the moment it runs, so the queue is strictly better for a phone that goes
offline.
