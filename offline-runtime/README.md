# Beast Assist — the runtime

Everything in the two sibling projects — the local model, the auto-replier, and
the assistant — behind a single launcher with a supervisor that restarts what
Android kills.

```bash
bash start-all.sh        # boot everything, supervise, Ctrl-C to stop
bash status.sh           # what's up, what's broken, what it said recently
bash stop-all.sh         # shut it all down
bash install-boot.sh     # come back automatically after a reboot
```

## What starts

| Component | Port | What it does |
|---|---|---|
| `llama-server` | 8080 | the model itself |
| `reply_server.py` | 8077 | offline auto-replier brain |
| `online-sync.py` | — | sends queued email/webhooks the moment a connection returns |
| `assistant.py` | — | on-demand CLI; needs no daemon, just the model |
| MacroDroid | 8090 | separate app; `status.sh` reports whether it's answering |

Offline-first, not offline-only: anything that physically needs a network gets
queued and completed automatically. See **[ONLINE.md](ONLINE.md)** for the task
sync and the optional cloud-model mode.

Order matters and the script enforces it: model first, then waits for it to
actually answer (`/health`), then starts anything that depends on it. That's why
you don't get "brain unreachable" errors during boot.

## Install

```bash
# Termux, from F-Droid (never the Play Store build)
pkg install llama-cpp python curl

# Put the three folders side by side in $HOME:
#   ~/offline-runtime/      this one
#   ~/offline-autoreply/
#   ~/offline-assistant/

chmod +x ~/offline-runtime/*.sh
nano ~/offline-runtime/config.env     # set MODEL= to your .gguf
bash ~/offline-runtime/start-all.sh --verify
```

`--verify` does a live round-trip through the model and reports what came back,
so you know the whole chain works rather than just that ports are open.

## config.env is the only file you edit

| Setting | Default | Notes |
|---|---|---|
| `MODEL` | `$HOME/models/model.gguf` | the GGUF file |
| `CTX` | 4096 | drop to 2048 if the model keeps getting killed |
| `THREADS` | 4 | try 6 or 8 on big.LITTLE chips |
| `LLM_PORT` / `BRAIN_PORT` | 8080 / 8077 | change if they clash |
| `ENABLE_AUTOREPLY` | 1 | 0 if you only want the assistant |
| `CHECK_EVERY` | 10 | seconds between health checks |
| `MAX_RESTARTS` / `RESTART_WINDOW` | 5 / 600 | give up after 5 crashes in 10 min |

Every value also honours the environment, so you can override without editing:

```bash
MODEL=~/models/qwen1.5b.gguf CTX=2048 bash start-all.sh
```

## What the supervisor actually does

Every `CHECK_EVERY` seconds it verifies both processes are alive and answering.
If one died, it restarts it — and logs why.

It is deliberately stingy about restarts. Five crashes inside ten minutes and it
**stops trying** and says so, because a crash loop on a phone means a flat
battery and a hot pocket. That pattern nearly always means the model doesn't fit
in RAM.

Two details that matter and were bugs in the first draft:

- **The brain runs under `exec`**, so the pid in `run/brain.pid` is the Python
  process itself. Without that, killing the wrapper left Python alive holding the
  port, and every restart died instantly on *"address already in use"* while the
  supervisor blamed a crash loop.
- **Restarts clear orphans first.** Before starting the brain or the model, any
  stale process on that port is killed. A restart should be a clean slate, not a
  race against the previous copy.

## Boot autostart

```bash
bash install-boot.sh
```

Installs `~/.termux/boot/offline-ai`, which waits for storage to settle (model
loading is I/O heavy and boot is a bad time to do it), takes a wakelock, then
starts the stack detached with `setsid nohup`.

Requires **Termux:Boot** from F-Droid — open it once after installing so Android
registers the hook. Test the exact boot path with:

```bash
bash ~/.termux/boot/offline-ai     # runs it exactly as boot would
```

Remove with `bash install-boot.sh --remove`.

## If it doesn't work

| Symptom | Cause | Fix |
|---|---|---|
| `Model not found` | `MODEL` path wrong | Edit `config.env`; check `ls ~/models` |
| Model never becomes ready | Not enough RAM | Run `free -m`, drop to a 1.5B model or `CTX=2048` |
| "gave up" in the log | Crash loop, almost always RAM | Smaller model / lower CTX |
| Brain dies every restart | Port held by an orphan | `bash stop-all.sh` then start again |
| Everything dies after ~10 min | Android froze Termux | Battery → Unrestricted; `pkg install termux-api` for the wakelock |
| Nothing after reboot | Termux:Boot not opened once | Open it from F-Droid, reinstall the hook |
| MacroDroid actions fail | Its HTTP server is off | Set port 8090 (not 8080) per `MACROS.md` |

Logs live in `logs/`: `runtime.log` (decisions), `llama.log`, `reply_server.log`,
`boot.log`. They rotate at ~5 MB so a long-running phone doesn't fill its storage.

## Where things are

```
~/offline-runtime/
  config.env          the only file you edit
  start-all.sh        boot + supervise
  status.sh           one-glance health
  stop-all.sh         clean shutdown
  install-boot.sh     reboot autostart
  online-sync.py      queues that drain when connectivity returns
  run/*.pid           live pids
  logs/*.log          everything that happened
```
