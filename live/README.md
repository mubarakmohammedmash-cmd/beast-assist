# live/ — the browser build

A single self-contained HTML file. No build step needed to use it, no server, no
dependencies.

| file | what it is |
|---|---|
| `index.html` | **the deliverable** — engine + UI inlined, open it anywhere |
| `engine.js` | JS port of `assistant.py`'s `rule_intent`, `parse_when`, `strip_time`, `tidy_title` |
| `template.html` | page shell with a `{{ENGINE}}` placeholder |
| `build.py` | inlines `engine.js` into `template.html` → `index.html` |

Rebuild after editing either source:

```bash
python3 live/build.py
```

Verified: the engine is diffed against the Python original on 20 phrases — identical
times, spans, titles and intents; the UI is driven in a headless DOM for reminders,
notes, timers, open, call and email.

State lives in `localStorage`, so each browser keeps its own reminders — there is no
server and nothing is shared between visitors.

## Launching apps from the page

A web page cannot list your installed apps — the browser blocks that, and no trick
gets around it. What it *can* do is fire an Android intent if it knows the package,
so `open dream league soccer` works from the page using
`intent://…#Intent;package=com.firsttouchgames.dls7;…` (with the Play Store as the
fallback URL when the app isn't installed). Built-in packages are in `BUILTIN_APPS`;
anything else goes in the **Apps (Android)** card as `name = package`.

The same command on the phone build really launches the app (`monkey -p <pkg>`),
because there the app list is readable.


## Cloud vault (Turso)

Memory, chat, reminders, notes and taught apps can live in a Turso database, so a second
phone picks up where the first left off.

- Database: `libsql://beast-ai-mmohammed.aws-us-west-2.turso.io`
- Table, created automatically: `vault(k TEXT PRIMARY KEY, memory TEXT, chat TEXT, state TEXT, apps TEXT, updated INTEGER)`
- Server code: `api/sync.js` (HTTP pipeline API). Env: `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`.
- The row key is `sha256("beastai.vault.v1:" + passphrase)`, computed **on the phone**. The
  passphrase is never sent anywhere, so the database cannot be read without it.
- In the app: tap the 🧠 chip → *connect a passphrase*. Same passphrase on another phone =
  same vault. Push is debounced 1.2 s after every change; pull happens on boot.
- Images are stripped from the cloud copy. The phone copy stays authoritative and offline-first.

Lost passphrase = unreachable vault (no reset). Lost Turso token = rotate it in the dashboard
and update `TURSO_AUTH_TOKEN`, then redeploy.
