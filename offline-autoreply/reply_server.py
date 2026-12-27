#!/usr/bin/env python3
"""
reply_server.py — Beast Assist auto-reply brain.

Why this exists:
  llama-server speaks JSON (OpenAI format). MacroDroid's HTTP Request action
  can do JSON, but parsing it reliably in a macro is fiddly and breaks easily.
  This tiny wrapper returns PLAIN TEXT -- exactly the message to send -- so the
  macro is a 3-step chain with nothing to break.

  Everything is stdlib. Nothing to pip install. No network calls except to
  llama-server on localhost (or your PC on the LAN).

Run:
  python reply_server.py
  # listens on http://127.0.0.1:8077

Endpoints:
  GET  /health                      -> "ok"
  POST /reply  (form or JSON)       -> plain-text reply, or EMPTY BODY if we
                                       should stay silent (see fail-safe rules)
       fields: text=..., sender=..., chat=...

Config: edit config.json next to this file. Logs go to replies.log (local only).
"""

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))

DEFAULTS = {
    # Where llama-server is running.
    "upstream": "http://127.0.0.1:8080/v1/chat/completions",
    "model": "local",
    "port": 8077,
    "host": "127.0.0.1",
    "upstream_timeout_seconds": 45,

    # Reply shape.
    "max_reply_chars": 220,
    "persona_file": "persona.md",

    # Quiet hours (24h clock, wraps midnight). Set both null to disable.
    "quiet_hours_start": 23,
    "quiet_hours_end": 7,
    "quiet_reply": "I'll get back to you in the morning.",

    # Never auto-reply to messages matching these -> a human must handle it.
    "blocked_patterns": [
        r"\botp\b", r"\bone[- ]time\b", r"\bverification code\b",
        r"\bpin\b", r"\bpassword\b", r"\bpasscode\b",
        r"\baccount number\b", r"\bsend (me )?(money|money|funds)\b",
        r"\btransfer\b", r"\bbvn\b", r"\bnin\b", r"\bcvv\b", r"\bcard number\b",
        r"\bclick (this|the) link\b", r"\bwa\.me/", r"\bbit\.ly\b",
    ],

    # Only reply to these senders (case-insensitive, substring match on the
    # notification title). Empty list = everyone.
    "allowed_senders": [],

    # Only reply when the incoming text matches one of these (empty = any).
    "trigger_patterns": [],

    # Rate limiting, in seconds. Prevents reply-loops and spam.
    "per_sender_cooldown": 90,
    "global_min_gap": 5,
    "max_replies_per_hour": 30,
}

_state = {"last_by_sender": {}, "last_global": 0.0, "hour": [], "started": time.time()}


def load_config():
    cfg = dict(DEFAULTS)
    path = os.path.join(HERE, "config.json")
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                cfg.update(json.load(fh))
        except Exception as exc:  # noqa: BLE001
            log(f"config.json unreadable ({exc}); using defaults")
    return cfg


def load_persona(cfg):
    path = os.path.join(HERE, cfg.get("persona_file") or "persona.md")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    except FileNotFoundError:
        return (
            "You are drafting a short reply to an incoming chat message on behalf "
            "of the phone's owner. Reply in one or two short sentences, in the same "
            "language and tone as the sender. Plain text only, no markdown, no "
            "emoji unless the sender used them. Never invent facts, prices, times, "
            "or commitments. If you cannot answer safely, reply exactly: SKIP"
        )


def log(line):
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    entry = f"[{stamp}] {line}"
    print(entry, flush=True)
    try:
        with open(os.path.join(HERE, "replies.log"), "a", encoding="utf-8") as fh:
            fh.write(entry + "\n")
    except Exception:  # noqa: BLE001
        pass


def in_quiet_hours(cfg):
    start, end = cfg.get("quiet_hours_start"), cfg.get("quiet_hours_end")
    if start is None or end is None:
        return False
    hour = datetime.now().hour
    if start == end:
        return False
    if start < end:
        return start <= hour < end
    return hour >= start or hour < end  # wraps midnight


def blocked(text, cfg):
    low = text.lower()
    for pat in cfg.get("blocked_patterns", []):
        try:
            if re.search(pat, low):
                return pat
        except re.error:
            continue
    return None


def render(messages, cfg):
    """Call llama-server's OpenAI-compatible endpoint. Returns text or None."""
    body = json.dumps(
        {
            "model": cfg.get("model", "local"),
            "messages": messages,
            "temperature": 0.6,
            "top_p": 0.9,
            "max_tokens": 160,
            "stream": False,
            # Stop the model rambling into fake dialogue turns.
            "stop": ["\n\n", "\nUser:", "\nSender:"],
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        cfg["upstream"],
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=cfg["upstream_timeout_seconds"]) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        return payload["choices"][0]["message"]["content"]
    except urllib.error.URLError as exc:
        log(f"UPSTREAM FAIL: {exc}")
        return None
    except Exception as exc:  # noqa: BLE001
        log(f"UPSTREAM ERROR: {exc}")
        return None


def clean(raw, cfg):
    if raw is None:
        return ""
    text = raw.strip()
    if not text:
        return ""
    if text.upper().startswith("SKIP"):
        return ""
    # Strip wrappers small models love adding. Order matters: quotes first,
    # because models often emit  "Reply: blah"  with the label inside quotes.
    for _ in range(3):
        before = text
        text = re.sub(r'^["\u201c\u2018\']\s*(.*?)\s*["\u201d\u2019\']$', r"\1", text, flags=re.S)
        text = re.sub(r"^\s*(reply|response|answer|message|text)\s*[:\-\u2013]\s*", "", text, flags=re.I)
        if text == before:
            break
    # Drop *stage directions* / _emphasis_ entirely rather than leaving bare words.
    text = re.sub(r"\*[^*\n]{1,60}\*", "", text)
    text = re.sub(r"(?<!\w)_[^_\n]{1,60}_(?!\w)", "", text)
    text = re.sub(r"[*_`#]+", "", text)          # remaining markdown chars
    text = re.sub(r"\s*\n+\s*", " ", text)       # single line
    text = re.sub(r"\s{2,}", " ", text).strip()
    # Cut at a sentence boundary if too long.
    limit = int(cfg.get("max_reply_chars", 220))
    if len(text) > limit:
        cut = text[:limit]
        stop = max(cut.rfind(". "), cut.rfind("! "), cut.rfind("? "))
        text = cut[: stop + 1] if stop > limit * 0.5 else cut.rsplit(" ", 1)[0] + "..."
    if not text or len(text) < 2:
        return ""
    return text


def rate_limited(sender, cfg):
    now = time.time()
    if now - _state["last_global"] < float(cfg.get("global_min_gap", 15)):
        return "global gap"
    last = _state["last_by_sender"].get(sender, 0)
    if now - last < float(cfg.get("per_sender_cooldown", 90)):
        return "sender cooldown"
    _state["hour"] = [t for t in _state["hour"] if now - t < 3600]
    if len(_state["hour"]) >= int(cfg.get("max_replies_per_hour", 30)):
        return "hourly cap"
    return None


def mark_sent(sender):
    now = time.time()
    _state["last_global"] = now
    _state["last_by_sender"][sender] = now
    _state["hour"].append(now)


def should_reply(text, sender, cfg):
    """Returns (ok, reason). reason is logged, never sent."""
    if not text or len(text.strip()) < 2:
        return False, "empty"
    allowed = cfg.get("allowed_senders") or []
    if allowed and not any(a.lower() in (sender or "").lower() for a in allowed):
        return False, f"sender '{sender}' not in allowed_senders"
    trig = cfg.get("trigger_patterns") or []
    if trig and not any(re.search(p, text, re.I) for p in trig):
        return False, "no trigger pattern match"
    hit = blocked(text, cfg)
    if hit:
        return False, f"BLOCKED by pattern {hit} -- human must handle"
    if in_quiet_hours(cfg):
        return False, "quiet hours"
    limited = rate_limited(sender, cfg)
    if limited:
        return False, f"rate limited ({limited})"
    return True, "ok"


class Handler(BaseHTTPRequestHandler):
    cfg = load_config()
    persona = load_persona(cfg)

    def log_message(self, fmt, *args):  # silence default access log
        pass

    def _send(self, code, body=b"", ctype="text/plain; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        path = urlparse(self.path).path
        if path == "/health":
            return self._send(200, b"ok")
        if path == "/reply":
            return self._reply(self._query_params())
        return self._send(404, b"not found")

    def _query_params(self):
        qs = parse_qs(urlparse(self.path).query)
        return {k: (v[0] if v else "") for k, v in qs.items()}

    def do_POST(self):  # noqa: N802
        if urlparse(self.path).path != "/reply":
            return self._send(404, b"not found")
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else ""
        ctype = (self.headers.get("Content-Type") or "").lower()

        # Query string carries the sender (safer: short, rarely has odd chars).
        params = self._query_params()

        if "application/json" in ctype:
            try:
                params.update(json.loads(raw) or {})
            except Exception:  # noqa: BLE001
                pass
        elif "text/plain" in ctype:
            # Raw body = the message text, verbatim. Immune to quotes, & and =.
            params["text"] = raw
        else:
            parsed = {k: (v[0] if v else "") for k, v in parse_qs(raw).items()}
            if parsed:
                params.update(parsed)
            elif raw:
                params["text"] = raw
        return self._reply(params)

    def _reply(self, params):
        text = str(params.get("text") or params.get("message") or "").strip()
        sender = str(params.get("sender") or params.get("title") or "").strip()
        chat = str(params.get("chat") or "").strip()

        ok, reason = should_reply(text, sender, self.cfg)
        if not ok:
            if reason == "quiet hours":
                away = (self.cfg.get("quiet_reply") or "").strip()
                if away:
                    log(f"{sender or '?'}: quiet hours -> canned reply")
                    return self._send(200, away.encode("utf-8"))
            log(f"{sender or '?'}: silent ({reason})")
            return self._send(200, b"")  # empty => macro sends nothing

        messages = [{"role": "system", "content": self.persona}]
        if chat:
            messages.append({"role": "system", "content": f"Chat/group name: {chat}"})
        if sender:
            messages.append({"role": "system", "content": f"Sender name: {sender}"})
        messages.append({"role": "user", "content": f"Incoming message:\n{text}"})

        raw = render(messages, self.cfg)
        out = clean(raw, self.cfg)
        if not out:
            log(f"{sender or '?'}: model produced nothing usable -> silent")
            return self._send(200, b"")

        mark_sent(sender)
        one_line = text.replace("\n", " ")[:70]
        log(f"{sender or '?'}: IN='{one_line}' OUT='{out}'")
        return self._send(200, out.encode("utf-8"))


def main():
    cfg = load_config()
    # Env overrides so start.sh can drive the port without editing config.json.
    if os.environ.get("BRAIN_PORT"):
        cfg["port"] = int(os.environ["BRAIN_PORT"])
    if os.environ.get("LLM_PORT"):
        cfg["upstream"] = f"http://127.0.0.1:{os.environ['LLM_PORT']}/v1/chat/completions"
    host, port = cfg.get("host", "127.0.0.1"), int(cfg.get("port", 8077))
    Handler.cfg = cfg
    Handler.persona = load_persona(cfg)
    if Handler.cfg["blocked_patterns"]:
        # Fail loudly if a pattern is malformed rather than silently ignoring it.
        for pat in Handler.cfg["blocked_patterns"]:
            try:
                re.compile(pat)
            except re.error as exc:
                print(f"FATAL: bad regex in blocked_patterns: {pat!r} ({exc})", file=sys.stderr)
                sys.exit(1)
    server = ThreadingHTTPServer((host, port), Handler)
    log(f"reply_server listening on http://{host}:{port}")
    log(f"upstream = {Handler.cfg['upstream']}")
    log(f"quiet hours = {Handler.cfg['quiet_hours_start']}:00 -> {Handler.cfg['quiet_hours_end']}:00")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("stopped")


if __name__ == "__main__":
    main()
