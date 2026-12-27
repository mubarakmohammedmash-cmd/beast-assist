#!/usr/bin/env python3
"""
online-sync.py — Beast Assist task sync. Performs the tasks that needed a
network, the moment one appears.

The offline stack stays offline on principle. But some tasks are physically
impossible without a connection (SMTP most obviously). So they get queued, and
this daemon watches for connectivity and drains the queue automatically. No more
remembering to run --flush-email.

  python online-sync.py                # watch + drain, forever (what start-all.sh runs)
  python online-sync.py --once         # single check and drain, then exit
  python online-sync.py --status       # queue depth + connectivity, then exit
  python online-sync.py --drain        # force a drain attempt now

Two queues are handled:
  ../offline-assistant/outbox/*.json   emails written by assistant.py
  ./deferred/*.json                    anything else needing network (webhooks, ...)

Failures are retried with exponential backoff, and after MAX_ATTEMPTS an item is
moved to failed/ rather than retried forever. A poison item must never wedge the
whole queue.
"""

import json
import os
import shutil
import socket
import subprocess
import sys
import time
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))

CONFIG = {
    "probe": ["1.1.1.1:53", "smtp.gmail.com:587"],
    "probe_timeout": 4,
    "check_every": 20,          # how often to look for connectivity changes
    "rescan_every": 120,        # while online, how often to look for new work
    "max_attempts": 5,
    "backoff_base_seconds": 120,
    "backoff_max_seconds": 3600,
    "notify": True,             # Termux notification on results (if available)
    "assistant_dir": "../offline-assistant",
    "deferred_dir": "deferred",
    "log_file": "logs/online.log",
}


def load():
    p = os.path.join(HERE, "config.env")
    # config.env is shell syntax; only pick the ONLINE_* bits out of it.
    if os.path.exists(p):
        try:
            for line in open(p, encoding="utf-8"):
                line = line.strip()
                if line.startswith("ONLINE_SYNC_EVERY="):
                    CONFIG["check_every"] = int(line.split("=", 1)[1].strip('"'))
                elif line.startswith("ONLINE_MAX_ATTEMPTS="):
                    CONFIG["max_attempts"] = int(line.split("=", 1)[1].strip('"'))
        except Exception:  # noqa: BLE001
            pass
    j = os.path.join(HERE, "online-sync.json")
    if os.path.exists(j):
        try:
            CONFIG.update(json.load(open(j, encoding="utf-8")))
        except Exception:  # noqa: BLE001
            pass
    # Environment overrides make this testable and scriptable.
    if os.environ.get("PROBE"):
        CONFIG["probe"] = [x.strip() for x in os.environ["PROBE"].split(",") if x.strip()]
    if os.environ.get("ONLINE_MAX_ATTEMPTS"):
        CONFIG["max_attempts"] = int(os.environ["ONLINE_MAX_ATTEMPTS"])
    if os.environ.get("ONLINE_CHECK_EVERY"):
        CONFIG["check_every"] = int(os.environ["ONLINE_CHECK_EVERY"])
    if os.environ.get("ASSISTANT_DIR"):
        CONFIG["assistant_dir"] = os.environ["ASSISTANT_DIR"]
    CONFIG["assistant_dir"] = os.path.abspath(os.path.join(HERE, CONFIG["assistant_dir"]))
    CONFIG["deferred_dir"] = os.path.abspath(os.path.join(HERE, CONFIG["deferred_dir"]))


def log(line):
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    entry = f"[{stamp}] {line}"
    # Only echo to the terminal when a human is actually watching. Under the
    # supervisor stdout is redirected to this same file, which would duplicate
    # every line if we printed unconditionally.
    if sys.stdout.isatty():
        print(entry, flush=True)
    path = os.path.join(HERE, CONFIG["log_file"])
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(entry + "\n")
    except Exception:  # noqa: BLE001
        pass


def notify(title, body):
    if not CONFIG.get("notify"):
        return
    try:
        subprocess.run(["termux-notification", "--id", "online-sync",
                        "--title", title, "--content", body, "--priority", "default"],
                       capture_output=True, timeout=10)
    except Exception:  # noqa: BLE001
        pass


# ── connectivity ─────────────────────────────────────────────────────────────

_last = {"online": None, "checked": 0.0}


def is_online(force=False):
    now = time.time()
    if not force and now - _last["checked"] < 5:
        return bool(_last["online"])
    online = False
    for target in CONFIG["probe"]:
        host, _, port = str(target).partition(":")
        try:
            socket.create_connection((host, int(port or 443)),
                                     timeout=CONFIG["probe_timeout"]).close()
            online = True
            break
        except OSError:
            continue
    _last["online"], _last["checked"] = online, now
    return online


# ── queues ───────────────────────────────────────────────────────────────────

def outbox_dir():
    return os.path.join(CONFIG["assistant_dir"], "outbox")


def items_in(directory):
    if not os.path.isdir(directory):
        return []
    out = []
    for name in sorted(os.listdir(directory)):
        if name.endswith(".json") and not name.startswith("."):
            out.append(os.path.join(directory, name))
    return out


def read_item(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception as exc:  # noqa: BLE001
        log(f"unreadable queue item {os.path.basename(path)}: {exc}")
        return None


def move_to_failed(path, directory):
    dest = os.path.join(directory, "failed")
    os.makedirs(dest, exist_ok=True)
    try:
        shutil.move(path, os.path.join(dest, os.path.basename(path)))
    except Exception:  # noqa: BLE001
        try:
            os.remove(path)
        except Exception:  # noqa: BLE001
            pass


def backoff_delay(attempts):
    base = CONFIG["backoff_base_seconds"] * (2 ** max(0, attempts - 1))
    return min(base, CONFIG["backoff_max_seconds"])


def ready_to_retry(item):
    """Skip items still in their backoff window so a flaky connection doesn't
    burn every attempt in the first minute."""
    attempts = int(item.get("attempts", 0) or 0)
    if attempts <= 0:
        return True
    last = item.get("last_attempt")
    if not last:
        return True
    try:
        when = datetime.fromisoformat(last)
    except Exception:  # noqa: BLE001
        return True
    return datetime.now() >= when + timedelta(seconds=backoff_delay(attempts))


def mark_failure(path, item, err):
    item["attempts"] = int(item.get("attempts", 0) or 0) + 1
    item["last_attempt"] = datetime.now().isoformat(timespec="seconds")
    item["last_error"] = str(err)[:300]
    try:
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(item, fh, indent=2)
    except Exception:  # noqa: BLE001
        pass


# ── senders ──────────────────────────────────────────────────────────────────

def send_email(item):
    """Delegate to the assistant's own SMTP code so there's one implementation."""
    sys.path.insert(0, CONFIG["assistant_dir"])
    import importlib
    import assistant  # noqa: PLC0415
    importlib.reload(assistant)
    assistant.load()

    cfg = assistant.CONFIG["smtp"]
    if not (cfg.get("user") and cfg.get("password")):
        raise RuntimeError("no SMTP credentials in offline-assistant/config.json")

    import smtplib
    from email.message import EmailMessage

    security = (cfg.get("security") or "starttls").lower()
    if security == "ssl":
        server = smtplib.SMTP_SSL(cfg["host"], int(cfg.get("port", 465)), timeout=30)
    else:
        server = smtplib.SMTP(cfg["host"], int(cfg.get("port", 587)), timeout=30)
    with server as s:
        if security == "starttls":
            s.starttls()
        if cfg.get("user"):
            s.login(cfg["user"], cfg["password"])
        msg = EmailMessage()
        msg["From"] = cfg.get("from") or cfg["user"]
        msg["To"] = item["to"]
        msg["Subject"] = item.get("subject") or "Message"
        msg.set_content(item.get("body") or "")
        s.send_message(msg)


def send_webhook(item):
    import urllib.request
    url = item.get("url")
    if not url:
        raise RuntimeError("webhook item has no url")
    body = json.dumps(item.get("payload") or {}).encode()
    req = urllib.request.Request(
        url, data=body, method=str(item.get("method") or "POST").upper(),
        headers={"Content-Type": "application/json",
                 **({"Authorization": f"Bearer {item['token']}"} if item.get("token") else {})})
    with urllib.request.urlopen(req, timeout=30) as r:
        if r.status >= 400:
            raise RuntimeError(f"HTTP {r.status}")


SENDERS = {"email": send_email, "webhook": send_webhook}


# ── draining ─────────────────────────────────────────────────────────────────

def drain_once(force=False):
    """Try each queued item. Returns (sent, failed, remaining)."""
    sent = failed = 0

    if not is_online(force=True):
        log("still offline - nothing attempted")
        return 0, 0, queue_depth()

    jobs = []
    for path in items_in(outbox_dir()):
        jobs.append((path, "email", outbox_dir()))
    for path in items_in(CONFIG["deferred_dir"]):
        item = read_item(path) or {}
        jobs.append((path, item.get("type", "webhook"), CONFIG["deferred_dir"]))

    if not jobs:
        return 0, 0, 0

    log(f"online - {len(jobs)} queued task(s) to attempt")
    for path, kind, directory in jobs:
        item = read_item(path)
        if item is None:
            continue
        if not ready_to_retry(item):
            continue
        sender = SENDERS.get(kind)
        if sender is None:
            log(f"unknown task type '{kind}' in {os.path.basename(path)} - moving to failed/")
            move_to_failed(path, directory)
            failed += 1
            continue
        label = item.get("to") or item.get("url") or os.path.basename(path)
        try:
            sender(item)
            os.remove(path)
            sent += 1
            log(f"sent [{kind}] -> {label}")
        except Exception as exc:  # noqa: BLE001
            mark_failure(path, item, exc)
            failed += 1
            attempts = int(item.get("attempts", 0) or 0)
            if attempts >= CONFIG["max_attempts"]:
                move_to_failed(path, directory)
                log(f"GAVE UP [{kind}] -> {label} after {attempts} attempts: {exc}")
            else:
                log(f"failed [{kind}] -> {label} (attempt {attempts}, "
                    f"retry in {backoff_delay(attempts)}s): {exc}")

    if sent or failed:
        remaining = queue_depth()
        notify("Queued tasks processed",
               f"{sent} sent, {failed} failed, {remaining} still waiting")
    return sent, failed, queue_depth()


def queue_depth():
    n = len(items_in(outbox_dir())) + len(items_in(CONFIG["deferred_dir"]))
    return n


def add_webhook(url, payload_file=None, token=None):
    payload = {}
    if payload_file and os.path.exists(payload_file):
        payload = json.load(open(payload_file, encoding="utf-8"))
    os.makedirs(CONFIG["deferred_dir"], exist_ok=True)
    item = {
        "type": "webhook", "url": url, "payload": payload, "token": token,
        "attempts": 0,
        "created": datetime.now().isoformat(timespec="seconds"),
    }
    name = f"{item['created'].replace(':', '')}_{abs(hash(url)) % 10000}.json"
    path = os.path.join(CONFIG["deferred_dir"], name)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(item, fh, indent=2)
    return path


def status():
    online = is_online(force=True)
    print(f"connectivity : {'ONLINE' if online else 'OFFLINE'}")
    print(f"email outbox : {len(items_in(outbox_dir()))} waiting  ({outbox_dir()})")
    print(f"deferred     : {len(items_in(CONFIG['deferred_dir']))} waiting  ({CONFIG['deferred_dir']})")
    for path in items_in(outbox_dir()) + items_in(CONFIG["deferred_dir"]):
        item = read_item(path) or {}
        n = int(item.get("attempts", 0) or 0)
        target = item.get("to") or item.get("url") or "?"
        print(f"  - {target}  attempts={n}"
              f"{'  (' + item.get('last_error', '')[:60] + ')' if n else ''}")
    failed_dir = os.path.join(outbox_dir(), "failed")
    if os.path.isdir(failed_dir):
        n = len([f for f in os.listdir(failed_dir) if f.endswith(".json")])
        if n:
            print(f"failed       : {n} (see {failed_dir})")


def main():
    load()
    args = sys.argv[1:]

    if "--status" in args:
        status()
        return 0
    if "--once" in args or "--drain" in args:
        sent, failed, remaining = drain_once(force=True)
        log(f"drain complete: {sent} sent, {failed} failed, {remaining} remaining")
        return 0
    if "--add-webhook" in args:
        i = args.index("--add-webhook")
        url = args[i + 1] if len(args) > i + 1 else ""
        if not url:
            print("usage: --add-webhook URL [payload.json]")
            return 2
        payload_file = args[i + 2] if len(args) > i + 2 else None
        path = add_webhook(url, payload_file)
        print(f"queued: {path}")
        return 0

    # ── watch loop ──
    log("online-sync watching (Ctrl-C to stop)")
    was_online = None
    last_scan = 0.0
    try:
        while True:
            online = is_online(force=True)
            now = time.time()

            if online != was_online:
                transition = was_online is not None
                if transition:
                    log(f"connectivity {'restored' if online else 'lost'}")
                was_online = online
                if online:
                    # Drain IMMEDIATELY on the transition. Waiting for the next
                    # periodic rescan would mean up to rescan_every seconds of
                    # "I'm online but nothing happened", which defeats the point.
                    pending = queue_depth()
                    if pending:
                        if transition:
                            notify("Back online", f"Processing {pending} queued task(s)")
                        last_scan = time.time()
                        drain_once(force=True)
                        continue

            if online and (now - last_scan >= CONFIG["rescan_every"]):
                last_scan = now
                if queue_depth() > 0:
                    drain_once(force=True)

            time.sleep(CONFIG["check_every"])
    except KeyboardInterrupt:
        log("stopped")
        return 0


if __name__ == "__main__":
    sys.exit(main())
