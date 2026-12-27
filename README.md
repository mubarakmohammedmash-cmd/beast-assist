# Beast AI

An assistant that runs on your Android phone: it chats, sees pictures, speaks its answers,
remembers what you tell it, keeps your reminders and alarms, launches your apps — and in
**agent mode** it plans, runs code and hands you working files.

Built for real Nigerian conditions: patchy data, power cuts, and plans where every megabyte
counts. The phone-side actions work in airplane mode; only the thinking needs the network.

**Live:** https://beast-assist.vercel.app
**Run it yourself:** `node server.js` → http://localhost:3000 (see below)

```
        you speak or type
                │
                ▼
   ┌────────────────────────┐        offline, no network, ever
   │ rules engine (engine.js)├──────► alarms · timers · reminders · notes · calendar
   └───────────┬────────────┘        dial · SMS · launch any app (intent://)
               │ only if it is a real question
               ▼
      /api/chat      one call, no state  ──► Grok 4.3 · Gemini · live facts
      /api/agent     plan → tools → answer ──► run_js · files · web
      /api/remember  pull durable facts  ──► memory that grows on its own
      /api/sync      cloud vault (Turso) ──► same memory on every device
```

## What it does

**Chat** — streaming answers, spoken aloud, one-tap always-listening mic, model picker
(Auto · smart, Grok, Gemini · fast, Deep · double-checked, Agent · does the work), pictures
in and questions about them.

**Conversations** — ☰ opens a drawer of your chats, newest first, with message counts and
times: search across titles and message text, rename, delete, and ＋ for a new one. Each
conversation keeps its own history and gets titled from your first message; the tab title
follows it. Nothing is wiped when you start a new chat, and the vault carries the whole list
to your other devices.

**Agent mode** — the model thinks, calls tools, reads the results, then answers:

| Tool | Purpose |
|---|---|
| `run_js` | real JavaScript in a `vm` sandbox — every number computed, code tested before delivery |
| `write_file` | complete files (html/css/js/json/md/txt/py) delivered to the phone with save/open |
| `read_file` | read back its own work and fix it |
| `fetch_url` | download a page or API and actually read it |
| `search_web` | live web search, with the source named |

**It runs what it builds, on the page** — when agent mode hands over a page or a script, the
app mounts it right in the chat: the files are bundled into a single HTML string (`<link>` →
inline `<style>`, `<script src>` → inline `<script>`) so it fetches **nothing** from the web,
and it runs in a sandboxed frame (`allow-scripts allow-forms allow-modals allow-popups`, no
`allow-same-origin`, so generated code cannot reach your chat, memory or vault key). Commands
`localhost`, `run it`, `run that`, `preview` and `open the app` run the last thing built —
offline, no model call. With nothing built it says so instead of searching the web.

**Live facts, not guesses** — the server fetches exchange rates (USD/NGN and eight other
pairs, both directions), crypto in USD and naira, weather for any city, the time anywhere,
Wikipedia summaries and dated headlines, and hands them to the model with an instruction to
use the exact figure. Anything time-sensitive routes to the web-grounded model first.

**Memory** — `remember that …`, plus automatic extraction of durable facts from ordinary
chat. Stored on the phone, injected into every question, synced to your own Turso database
behind a passphrase only you hold.

**Your phone, actually controlled** — alarms and timers through the Clock app, reminders with
an internal watcher, calendar `.ics`, dial/SMS/email, and app launching by package name for
~55 built-in apps (Dream League Soccer, WhatsApp, OPay, PalmPay, Kuda, Bolt…). Say
`learn app <name> = <package>` for anything else. All of it with **zero network calls**.

**Copy, edit, export** — copy any message, edit a message you sent and resend it, export the
conversation as JSON, wipe everything with one button.

## Run it on your own machine

```bash
git clone https://github.com/mubarakmohammedmash-cmd/beast-assist
cd beast-assist
cp .env.example .env      # paste OPENROUTER_API_KEY (free at openrouter.ai/keys)
node server.js
```

```
  Beast AI — local server
  ─────────────────────────────────────────────
  this PC     : http://localhost:3000
  same Wi-Fi  : http://192.168.x.x:3000   (open this on your phone)
```

`server.js` has **no dependencies**: it serves `live/` and mounts the same three serverless
functions Vercel runs, so localhost is not a mock — it hits the real models and your real
vault. Binds `0.0.0.0`, so your phone can use your PC as the backend on the same Wi-Fi
(voice needs a secure context, so it stays on `localhost` unless you add HTTPS).

## Deploy

Static site in `live/`, functions in `api/`, deployed to Vercel with `outputDirectory: live`
and build/install commands set to `true`. Environment variables (never in the repo):

| Variable | Needed for |
|---|---|
| `OPENROUTER_API_KEY` | the brains — chat, agent, fact extraction, web search |
| `GOOGLE_API_KEY`, `GROK_API_KEY` | optional direct providers, used last in the fallback chain |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | the cloud vault |

## Layout

```
live/            the app: template.html (source) + engine.js → index.html via build.py
live/index.html  built page, served directly — do not hand-edit
api/chat.js      streaming proxy: live-data tools, model ladder, prompt, long-chat summariser
api/agent.js     the tool loop
api/remember.js  fact extraction
api/sync.js      Turso vault over the libsql HTTP pipeline
server.js        local server that mounts all four
offline-*/       the original offline assistant, runtime scripts and references
web/             python web UI for the offline engine
```

Rebuild the page after editing `live/template.html`:

```bash
python3 live/build.py && node --check /tmp/extracted.js
```

## Honest limits

- **The brain is capped by credits, not code.** The OpenRouter account runs at $0, which
  allows only a small per-step budget and rules out the frontier models entirely (they
  answer 402). The agent adapts to that; adding credit and switching one constant is the
  single biggest upgrade available.
- **The cloud vault is only as safe as your passphrase.** Only `sha256("beastai.vault.v1:" +
  passphrase)` is sent, and that hash *is* the row key — so nobody can read a vault without
  it, and nobody can recover it if you forget it.
- **Images are never synced.** The vault holds text, actions and file names only.
- **No shell on your phone.** Agent tools run server-side. Running commands on the device
  would mean handing a cloud model root; that is not wired up on purpose.
- **"localhost" runs in the page, not on a server.** Built pages execute in a sandboxed frame
  inside the app — they cannot touch your files or contacts, and there is no port to open. For
  a real server on your own machine, run `node server.js`.
- WhatsApp and friends launch by package name — that is the supported Android path, and it
  never sends you to the Play Store.

## Licence

Personal project, shared as-is. Keys, tokens and the vault passphrase are yours; they are
gitignored and never committed.
