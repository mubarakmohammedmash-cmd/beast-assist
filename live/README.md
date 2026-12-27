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
