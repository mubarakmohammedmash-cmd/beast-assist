#!/usr/bin/env python3
"""
Beast Assist — local web UI.

Run it on any computer and drive Beast Assist from a browser:

    python3 webui.py                      # http://localhost:8000
    PORT=9000 python3 webui.py            # different port
    MODEL_URL=http://192.168.1.50:8080/v1 python3 webui.py

It reuses the *same* intent engine as the Android app (offline-assistant/
assistant.py) — identical time parsing, identical command grammar — but the
actions are adapted to a desktop: reminders fire in the page, "call X" gives you
a tel: link, alarms become timers. No Android required.

The model is optional. With no model connected it still does reminders, timers,
notes, email queueing and links; only questions need the LLM. That's the whole
point of "rules first, model second".

No dependencies beyond the standard library.
"""

import importlib.util
import json
import os
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

PORT = int(os.environ.get("PORT", "8000"))
MODEL_URL = os.environ.get("MODEL_URL", "http://127.0.0.1:8080/v1").rstrip("/")
MODEL_NAME = os.environ.get("MODEL_NAME", "local")
STATE_FILE = os.path.join(HERE, "state.json")
# Are we on the Android device itself? Then "open X" launches the real app
# instead of handing you a link. On a PC there is nothing to launch.
ANDROID = bool(os.environ.get("ANDROID")) or os.path.isdir("/data/data/com.termux")


def launch_thing(kind, value):
    """Launch an installed package (or a URL) on Android. Returns (ok, detail)."""
    launcher = getattr(ENGINE, "launch", None)
    if launcher is not None:
        try:
            return launcher(kind, value)
        except Exception as exc:  # noqa: BLE001
            return False, str(exc)
    return False, "this build has no launcher"


def load_engine():
    """Import the Android assistant's engine — same grammar, same time parser."""
    path = os.path.join(ROOT, "offline-assistant", "assistant.py")
    if not os.path.exists(path):
        return None
    spec = importlib.util.spec_from_file_location("beast_engine", path)
    mod = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(mod)
        mod.CONTACTS.clear()
        # assistant.py only calls load() from its own main(), so importing it
        # leaves APPS and WEB empty — which is exactly why "open dream league
        # soccer" used to fail here even with apps.json filled in.
        try:
            mod.load()
        except Exception as exc:  # noqa: BLE001
            print(f"apps.json not loaded: {exc}", file=sys.stderr)
        return mod
    except Exception as exc:  # noqa: BLE001
        print(f"engine unavailable: {exc}", file=sys.stderr)
        return None


ENGINE = load_engine()
STARTED = time.time()
LOCK = threading.Lock()
STATE = {"reminders": [], "log": []}


def load_state():
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, encoding="utf-8") as fh:
                data = json.load(fh)
            STATE["reminders"] = data.get("reminders", [])
            STATE["log"] = data.get("log", [])[-40:]
        except Exception:  # noqa: BLE001
            pass


def save_state():
    with LOCK:
        try:
            with open(STATE_FILE, "w", encoding="utf-8") as fh:
                json.dump({"reminders": STATE["reminders"],
                           "log": STATE["log"][-40:]}, fh, indent=2)
        except Exception:  # noqa: BLE001
            pass


def model_status():
    try:
        with urlopen(f"{MODEL_URL}/models", timeout=3) as r:
            data = json.loads(r.read())
        names = [m.get("id") for m in data.get("data", [])]
        return True, (names[0] if names else MODEL_NAME)
    except Exception:  # noqa: BLE001
        return False, None


def ask_model(prompt, history=None):
    messages = [{"role": "system", "content":
                 "You are Beast Assist, a concise offline assistant. Answer in 1-3 "
                 "short sentences, plain text, no markdown. If you don't know, say so."}]
    for h in (history or [])[-6:]:
        messages.append(h)
    messages.append({"role": "user", "content": prompt})
    body = json.dumps({"model": MODEL_NAME, "messages": messages,
                       "temperature": 0.6, "max_tokens": 220, "stream": False}).encode()
    req = Request(f"{MODEL_URL}/chat/completions", data=body,
                  headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urlopen(req, timeout=90) as r:
            return json.loads(r.read())["choices"][0]["message"]["content"].strip()
    except URLError as exc:
        return (f"__NOMODEL__No model is connected ({exc.reason}). "
                f"Start one with:  llama-server -m model.gguf --port 8080")
    except Exception as exc:  # noqa: BLE001
        return f"__NOMODEL__Model error: {exc}"


# ── actions ──────────────────────────────────────────────────────────────────

def add_reminder(title, when_dt):
    item = {"id": int(time.time() * 1000), "title": title,
            "when": when_dt.isoformat(timespec="seconds"),
            "human": when_dt.strftime("%a %d %b, %H:%M"),
            "done": False, "notified": False}
    with LOCK:
        STATE["reminders"].append(item)
    save_state()
    return item


def notes_path():
    return os.path.join(HERE, "notes.md")


def append_note(text):
    with open(notes_path(), "a", encoding="utf-8") as fh:
        fh.write(f"- {datetime.now().strftime('%Y-%m-%d %H:%M')} :: {text}\n")
    return sum(1 for _ in open(notes_path(), encoding="utf-8"))


def queue_email(to, subject, body):
    d = os.path.join(HERE, "outbox")
    os.makedirs(d, exist_ok=True)
    item = {"to": to, "subject": subject, "body": body, "attempts": 0,
            "created": datetime.now().isoformat(timespec="seconds")}
    name = f"{item['created'].replace(':', '')}_{abs(hash(to)) % 9999}.json"
    with open(os.path.join(d, name), "w", encoding="utf-8") as fh:
        json.dump(item, fh, indent=2)
    return item


def handle(text, history=None):
    """One command in, one result out. Same pipeline order as the phone."""
    text = (text or "").strip()
    if not text:
        return {"ok": False, "kind": "none", "message": "Say something first."}

    if not ENGINE:
        return {"ok": False, "kind": "error",
                "message": "Engine not found — is offline-assistant/ next to web/?"}

    action = ENGINE.rule_intent(text) or {"intent": "chat", "question": text}
    kind = action.get("intent", "chat")
    action["_raw"] = text

    if kind == "chat":
        answer = ask_model(action.get("question") or text, history)
        if answer.startswith("__NOMODEL__"):
            return {"ok": False, "kind": "chat", "no_model": True,
                    "message": answer.replace("__NOMODEL__", "")}
        return {"ok": True, "kind": "chat", "message": answer}

    if kind in ("reminder", "calendar", "alarm", "timer"):
        when, evidence = ENGINE.parse_when(text)
        if not when:
            return {"ok": False, "kind": kind,
                    "message": "I need a time — try 'remind me to call Ada at 4pm'."}
        raw_title = (action.get("title") or action.get("label")
                     or action.get("app") or text)
        title = ENGINE.tidy_title(ENGINE.strip_time(raw_title, evidence)) or "Reminder"
        item = add_reminder(title, when)
        verb = "Timer" if kind == "timer" else "Reminder"
        return {"ok": True, "kind": "reminder",
                "message": f"{verb} set for {item['human']}: {title}",
                "reminder": item}

    if kind == "note":
        txt = (action.get("text") or "").strip() or text
        n = append_note(txt)
        return {"ok": True, "kind": "note",
                "message": f"Noted: {txt}", "notes": n}

    if kind == "email":
        import re
        to = (action.get("to") or "")
        if "@" not in to:
            m = re.search(r"[^@\s]+@[^@\s]+\.[A-Za-z]{2,}", text)
            to = m.group(0) if m else ""
        if "@" not in to:
            return {"ok": False, "kind": "email",
                    "message": "I need an address — try 'email report to you@example.com'."}
        subject = re.sub(r"^email\s+", "", text, flags=re.I)
        subject = re.sub(r"\s+to\s+\S+@\S+.*$", "", subject, flags=re.I).strip()
        queue_email(to, subject[:80] or "Message", text)
        return {"ok": True, "kind": "email",
                "message": f"Email queued to {to}. It sends when a mail relay is "
                           f"configured and connectivity returns."}

    if kind == "open":
        spoken = action.get("app") or ""
        k, value, note = ENGINE.resolve_app(spoken)
        if k == "web":
            # on Android, open it with the system browser too
            if ANDROID:
                ok, detail = launch_thing("web", value)
                return {"ok": ok, "kind": "open",
                        "message": f"Opened {value}" if ok else f"Couldn't open {value}: {detail}",
                        "url": value}
            return {"ok": True, "kind": "open", "message": f"Open {value}",
                    "url": value}
        if k == "pkg":
            # a real installed app: launch it, don't send you to a web page
            shown = note or spoken
            if not ANDROID:
                return {"ok": False, "kind": "open",
                        "message": f"{shown} is an Android app ({value}) — this machine "
                                   f"can't launch it. Ask the phone.",
                        "url": f"https://play.google.com/store/apps/details?id={value}"}
            ok, detail = launch_thing("pkg", value)
            return {"ok": ok, "kind": "open",
                    "message": (f"Opened {shown} ({value})" if ok
                                else f"Found {shown} ({value}) but couldn't launch it: {detail}")}
        return {"ok": False, "kind": "open",
                "message": note or (f"I don't know an app called '{spoken}'. "
                                    f"Run `python3 offline-assistant/assistant.py --apps` "
                                    f"to index what's installed, or add it to apps.json.")}

    if kind in ("call", "sms"):
        target = action.get("target") or ""
        digits = "".join(c for c in target if c.isdigit() or c == "+")
        if len(digits) >= 7:
            return {"ok": True, "kind": kind, "message": f"Dial {digits}",
                    "url": f"tel:{digits}"}
        return {"ok": False, "kind": kind,
                "message": f"No number for '{target}'. Add it to contacts.json on "
                           f"the phone, or type the number directly."}

    if kind == "toggle":
        return {"ok": False, "kind": "toggle",
                "message": "Hardware toggles only exist on the phone."}

    return {"ok": False, "kind": kind,
            "message": f"I understood '{kind}' but this machine can't do that one."}


# ── HTTP ─────────────────────────────────────────────────────────────────────

PAGE = r"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Beast Assist</title>
<style>
  :root{--bg:#0b0f14;--panel:#141b23;--line:#233040;--txt:#e6edf3;--dim:#8b9bb0;
        --ok:#3fb950;--warn:#d29922;--bad:#f85149;--acc:#58a6ff}
  *{box-sizing:border-box}
  body{margin:0;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
       background:var(--bg);color:var(--txt);min-height:100vh}
  header{display:flex;align-items:center;gap:12px;padding:14px 20px;
         border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:5}
  header h1{font-size:17px;margin:0;letter-spacing:.3px}
  header h1 span{color:var(--acc)}
  .chip{font-size:12px;padding:3px 9px;border-radius:999px;border:1px solid var(--line);color:var(--dim)}
  .chip b{font-weight:600}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:1px}
  .on{background:var(--ok)} .off{background:var(--bad)} .mid{background:var(--warn)}
  main{max-width:860px;margin:0 auto;padding:22px 18px 80px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:16px}
  .say{display:flex;gap:10px}
  input[type=text]{flex:1;background:#0e141b;border:1px solid var(--line);border-radius:9px;
        padding:13px 14px;color:var(--txt);font-size:15px;outline:none}
  input[type=text]:focus{border-color:var(--acc)}
  button{background:var(--acc);color:#04121f;border:0;border-radius:9px;padding:13px 20px;
        font-weight:700;font-size:15px;cursor:pointer}
  button:disabled{opacity:.5;cursor:default}
  button.ghost{background:transparent;color:var(--dim);border:1px solid var(--line);font-weight:500;
        padding:8px 12px;font-size:13px}
  .hint{color:var(--dim);font-size:13px;margin-top:10px}
  .hint code{background:#0e141b;border:1px solid var(--line);border-radius:5px;padding:1px 6px}
  .row{display:flex;align-items:flex-start;gap:10px;padding:11px 0;border-bottom:1px solid var(--line)}
  .row:last-child{border-bottom:0}
  .row .ico{font-size:16px;line-height:1.3;width:20px;flex:none}
  .row .body{flex:1;min-width:0}
  .row .when{color:var(--dim);font-size:12px}
  .ok{color:var(--ok)} .bad{color:var(--bad)}
  .due{background:rgba(210,153,34,.12);border:1px solid var(--warn);border-radius:9px;padding:10px 12px;margin-bottom:12px}
  h2{font-size:13px;text-transform:uppercase;letter-spacing:.8px;color:var(--dim);margin:0 0 8px}
  a{color:var(--acc)}
  .empty{color:var(--dim);font-size:14px;padding:6px 0}
  select{background:#0e141b;color:var(--txt);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font-size:13px}
  label.sw{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dim);cursor:pointer}
  .mic{background:#0e141b;border:1px solid var(--line);color:var(--txt);padding:0 14px;font-size:18px}
  .mic.rec{border-color:var(--bad);color:var(--bad);animation:pulse 1s infinite}
  @keyframes pulse{50%{opacity:.45}}
  .vgrid{display:flex;flex-wrap:wrap;gap:14px;align-items:center}
  .vbig{display:flex;align-items:center;gap:10px;font-size:15px;color:var(--txt);cursor:pointer;
        border:1px solid var(--line);border-radius:10px;padding:10px 14px;background:#0e141b}
  .vbig input{width:18px;height:18px;accent-color:var(--acc);cursor:pointer}
  .vbig b{font-weight:600}
  .presets{display:flex;gap:7px;flex-wrap:wrap}
  .preset{background:transparent;color:var(--dim);border:1px solid var(--line);border-radius:999px;
          padding:7px 13px;font-size:13px;font-weight:500;cursor:pointer}
  .preset.sel{background:var(--acc);color:#04121f;border-color:var(--acc);font-weight:700}
  .spk{background:transparent;border:0;color:var(--dim);cursor:pointer;padding:0 4px;font-size:14px;flex:none}
  .spk:hover{color:var(--acc)}
  .vnote{color:var(--dim);font-size:12px;margin-top:10px}
  .vnote b{color:var(--warn);font-weight:600}
</style></head><body>
<header>
  <h1>Beast <span>Assist</span></h1>
  <span class="chip" id="mchip"><span class="dot off" id="mdot"></span><b id="mtxt">model</b></span>
  <span class="chip" id="qchip">queue <b id="qnum">0</b></span>
  <span style="flex:1"></span>
  <span class="chip" id="vchip">🔊 <b id="vstate">voice off</b></span>
</header>
<main>
  <div id="due"></div>

  <div class="card">
    <div class="say">
      <input type="text" id="cmd" placeholder="call Chidi · remind me to take my drugs at 9pm · open google.com"
             autocomplete="off" autofocus>
      <button class="mic" id="mic" title="Speak instead of typing">🎤</button>
      <button id="go">Run</button>
    </div>
    <div class="hint" id="micnote" style="color:var(--acc);margin-top:6px"></div>
    <div class="hint">
      Try: <code>remind me to check the pot in 20 minutes</code> ·
      <code>note buy milk</code> · <code>appointment with the dentist on tuesday at 11am</code> ·
      <code>what is a sinking fund</code>
    </div>
  </div>

  <div class="card">
    <h2>Voice</h2>
    <div class="vgrid">
      <label class="vbig"><input type="checkbox" id="speak"><b>Speak replies</b></label>
      <select id="voice"><option value="">system default</option></select>
      <button class="ghost" id="vtest">▶ test voice</button>
    </div>
    <div class="presets" style="margin-top:12px" id="presets"></div>
    <div class="vnote">
      <b>Mic needs internet.</b> Chrome sends speech to Google to transcribe it, so the
      🎤 button won't work offline or in the sandboxed preview — typing always does.
      Speaking replies is fully offline: it's your device's own text-to-speech.
    </div>
  </div>

  <div class="card">
    <h2>Activity</h2>
    <div id="log"><div class="empty">Nothing yet. Say something above.</div></div>
  </div>

  <div class="card">
    <h2>Reminders <button class="ghost" id="clear" style="float:right;margin-top:-6px">clear done</button></h2>
    <div id="rem"><div class="empty">No reminders set.</div></div>
  </div>
</main>
<script>
const $ = s => document.querySelector(s);
let reminders = [], spoken = [];

function esc(s){ return (s||'').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

// ── voice ───────────────────────────────────────────────────────────────────
// Output = the browser's own speechSynthesis, which on Android is Google TTS
// running on the device. Offline by nature. Nothing is recorded or uploaded.
const PRESETS = [
  {id:'calm',   name:'Calm',   rate:0.95, pitch:1.00},
  {id:'bright', name:'Bright', rate:1.05, pitch:1.20},
  {id:'deep',   name:'Deep',   rate:0.90, pitch:0.80},
  {id:'brisk',  name:'Brisk',  rate:1.20, pitch:1.05},
];
let preset = {rate:0.98, pitch:1.0};

const presetsBox = $('#presets');
presetsBox.innerHTML = PRESETS.map(p =>
  '<button class="preset" data-p="'+p.id+'">'+p.name+'</button>').join('');
presetsBox.onclick = e => {
  const b = e.target.closest('.preset'); if (!b) return;
  const p = PRESETS.find(x => x.id === b.dataset.p);
  preset = {rate:p.rate, pitch:p.pitch};
  [...presetsBox.children].forEach(c => c.classList.toggle('sel', c === b));
  testVoice();
};
// start on "Calm"
[...presetsBox.children][0].classList.add('sel');

function loadVoices(){
  const sel = $('#voice');
  const vs = (window.speechSynthesis ? speechSynthesis.getVoices() : []) || [];
  if (!vs.length) return;                     // Android fills this late; retried below
  sel.innerHTML = '<option value="">system default</option>';
  vs.forEach(v => { const o = document.createElement('option');
                    o.value = v.name; o.textContent = v.name + ' (' + v.lang + ')';
                    sel.appendChild(o); });
}
loadVoices();
if (window.speechSynthesis){
  speechSynthesis.onvoiceschanged = loadVoices;
  setTimeout(loadVoices, 300); setTimeout(loadVoices, 1200);
}
$('#voice').addEventListener('focus', loadVoices);

function voiceOn(){ return $('#speak').checked; }
function updateVChip(){
  $('#vstate').textContent = voiceOn() ? 'voice on' : 'voice off';
  $('#vchip').style.borderColor = voiceOn() ? 'var(--ok)' : 'var(--line)';
  localStorage.setItem('beast.voice', voiceOn() ? '1' : '0');
}
$('#speak').onchange = () => { updateVChip(); if (voiceOn()) testVoice(); };
// remember the choice, default to on when the browser can actually speak
$('#speak').checked = localStorage.getItem('beast.voice') !== '0' && !!window.speechSynthesis;
updateVChip();

function speak(text, force){
  if (!window.speechSynthesis) return;
  if (!voiceOn() && !force) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const want = $('#voice').value;
    if (want){ const v = speechSynthesis.getVoices().find(v => v.name === want); if (v) u.voice = v; }
    u.rate = preset.rate; u.pitch = preset.pitch;
    lastSpoken = text;
    speakingNow = true;
    if (listening && recog) { try { recog.stop(); } catch (e) {} }
    const resume = () => {
      speakingNow = false;
      if (listening) { try { recog.start(); } catch (e) {} }
    };
    u.onend = resume; u.onerror = resume;
    speechSynthesis.speak(u);
  } catch(e){ /* preview iframes may block audio; not fatal */ }
}
function testVoice(){
  speak('Beast Assist is listening. Reminders, notes and questions, all offline.', true);
}
$('#vtest').onclick = testVoice;

// ── mic: a session that keeps listening, not one command per tap ───────────
// (Chrome still transcribes via Google, so this needs a connection.)
// Ignore what the mic hears when that is our own voice coming out of the speaker,
// or a duplicate of the command that just ran.
let lastSpoken = '', lastHeard = '', lastHeardAt = 0;
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
function isEcho(txt) {
  const t = norm(txt);
  if (!t) return true;
  const now = Date.now();
  if (t === lastHeard && now - lastHeardAt < 2500) return true;   // double-tap of the same words
  const spoken = norm(lastSpoken);
  if (spoken) {
    const words = t.split(' ').filter(w => w.length > 3);
    if (words.length) {
      const hit = words.filter(w => spoken.includes(w)).length;
      if (hit / words.length >= 0.7) return true;                 // it is echoing the reply
    }
  }
  return false;
}

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let listening = false, recog = null, recErrors = 0, speakingNow = false, resumeTimer = null;

function micPaint(){
  const b = $('#mic');
  b.classList.toggle('rec', listening);
  b.textContent = listening ? '\u23F9' : '\u{1F3A4}';
  b.title = listening ? 'Stop listening' : 'Start listening - stays on for every command';
  const n = $('#micnote');
  if (n) n.textContent = listening ? 'Listening\u2026 just talk. Tap \u23F9 when you are done.' : '';
}
function stopListening(msg){
  listening = false; micPaint();
  if (recog) { try { recog.stop(); } catch (e) {} }
  if (msg) addRow({ok:false, message: msg});
}
function startListening(){
  if (!SR){ addRow({ok:false, message:'This browser has no speech recognition. Type instead.'}); return; }
  listening = true; recErrors = 0; micPaint();
  recog = new SR();
  recog.lang = navigator.language || 'en-US';
  recog.continuous = true;
  recog.interimResults = false;
  recog.maxAlternatives = 1;
  recog.onresult = e => {
    let txt = '';
    for (let i = e.resultIndex; i < e.results.length; i++)
      if (e.results[i].isFinal) txt += e.results[i][0].transcript;
    txt = txt.trim();
    if (!txt) return;
    if (isEcho(txt)) return;                 // our own voice, or a repeat
    lastHeard = norm(txt); lastHeardAt = Date.now();
    recErrors = 0;
    $('#cmd').value = txt;
    run();
  };
  recog.onerror = e => {
    const err = (e && e.error) || '';
    if (err === 'no-speech' || err === 'aborted') return;
    recErrors++;
    if (/not-allowed|service-not-allowed/.test(err))
      return stopListening('Microphone blocked. Allow it in the address bar, then tap the mic again.');
    if (/network/.test(err))
      return stopListening('Mic needs internet - Chrome sends audio to Google. Typing works offline.');
    if (recErrors >= 3) stopListening('Mic keeps failing (' + err + '). Tap the mic to try again.');
  };
  recog.onend = () => {
    if (!listening || speakingNow) return;
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      if (!listening || speakingNow) return;
      try { recog.start(); } catch (e) {}
    }, 900);   // let the speaker go quiet first, or it transcribes itself
  };
  try { recog.start(); } catch (e) { stopListening('Could not start the mic.'); }
}
$('#mic').onclick = () => (listening ? stopListening() : startListening());
micPaint();

function addRow(r){
  const div = document.createElement('div');
  div.className = 'row';
  const fail = !r.ok;
  div.innerHTML = '<div class="ico '+(fail?'bad':'ok')+'">'+(fail?'!':'✓')+'</div>'+
    '<div class="body"><div>'+esc(r.message)+'</div>'+(r.url?'<div class="when"><a href="'+esc(r.url)+'" target="_blank" rel="noopener">'+esc(r.url)+'</a></div>':'')+'</div>';
  if (!r._user){
    const spk = document.createElement('button');
    spk.className = 'spk'; spk.textContent = '🔊'; spk.title = 'say it again';
    spk.onclick = () => speak(r.message, true);
    div.appendChild(spk);
  }
  const log = $('#log'); if (log.querySelector('.empty')) log.innerHTML='';
  log.prepend(div);
  while (log.children.length > 30) log.lastChild.remove();
  if (r.ok && !fail && !r._user) speak(r.message);   // never read the user's words back
}

async function run(){
  const el = $('#cmd'), text = el.value.trim();
  if (!text) return;
  el.value=''; $('#go').disabled = true;
  addRow({ok:true, message: text, url: null, _user:true});
  try{
    const res = await fetch('api/command', {method:'POST', headers:{'Content-Type':'application/json'},
                                           body: JSON.stringify({text})});
    const data = await res.json();
    addRow(data);
    if (data.reminder) { reminders.push(data.reminder); renderReminders(); }
    tick();
  } catch(e){ addRow({ok:false, message:'Request failed: '+e.message}); }
  $('#go').disabled = false; el.focus();
}

$('#go').onclick = run;
$('#cmd').addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
$('#clear').onclick = async () => {
  await fetch('api/clear', {method:'POST'}); reminders = reminders.filter(r => !r.done); renderReminders();
};

function renderReminders(){
  const box = $('#rem');
  const live = reminders.filter(r => !r.done);
  if (!live.length){ box.innerHTML = '<div class="empty">No reminders set.</div>'; return; }
  box.innerHTML = live.map(r =>
     '<div class="row"><div class="ico">⏰</div><div class="body"><div>'+esc(r.title)+'</div>'+
     '<div class="when">'+esc(r.human)+'</div></div></div>').join('');
}

async function tick(){
  try{
    const s = await (await fetch('api/state')).json();
    $('#mdot').className = 'dot ' + (s.model.ok ? 'on' : 'off');
    $('#mtxt').textContent = s.model.ok ? (s.model.name || 'model ready') : 'no model';
    $('#qnum').textContent = s.queue;
    reminders = s.reminders;
    renderReminders();
    const due = s.reminders.filter(r => r.due && !r.notified);
    $('#due').innerHTML = due.map(r =>
      '<div class="due">🔔 <b>'+esc(r.title)+'</b> — due now ('+esc(r.human)+')</div>').join('');
    due.forEach(r => { r.notified = true; speak('Reminder: ' + r.title);
      try{ if (window.Notification && Notification.permission==='granted') new Notification('Beast Assist', {body: r.title}); }catch(e){} });
  }catch(e){}
}
if (window.Notification && Notification.permission === 'default') { try{ Notification.requestPermission(); }catch(e){} }
tick(); setInterval(tick, 5000);
</script>
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype="application/json"):
        raw = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(raw)
        except Exception:  # noqa: BLE001
            pass

    def do_GET(self):  # noqa: N802
        path = urlparse(self.path).path
        if path in ("/", "/index.html"):
            return self._send(200, PAGE, "text/html")
        if path == "/api/state":
            now = datetime.now()
            rem = []
            for r in STATE["reminders"]:
                r2 = dict(r)
                try:
                    r2["due"] = not r.get("done") and datetime.fromisoformat(r["when"]) <= now
                except Exception:  # noqa: BLE001
                    r2["due"] = False
                rem.append(r2)
            ok, name = model_status()
            q = 0
            od = os.path.join(HERE, "outbox")
            if os.path.isdir(od):
                q = len([f for f in os.listdir(od) if f.endswith(".json")])
            return self._send(200, json.dumps({
                "model": {"ok": ok, "name": name},
                "queue": q,
                "reminders": rem,
                "uptime": int(time.time() - STARTED),
            }))
        return self._send(404, json.dumps({"error": "not found"}))

    def do_POST(self):  # noqa: N802
        path = urlparse(self.path).path
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else "{}"
        if path == "/api/command":
            try:
                data = json.loads(raw or "{}")
            except Exception:  # noqa: BLE001
                return self._send(400, json.dumps({"ok": False, "message": "bad json"}))
            result = handle(data.get("text", ""), data.get("history"))
            return self._send(200, json.dumps(result))
        if path == "/api/clear":
            with LOCK:
                STATE["reminders"] = [r for r in STATE["reminders"] if not r.get("done")]
            save_state()
            return self._send(200, json.dumps({"ok": True}))
        return self._send(404, json.dumps({"error": "not found"}))


def main():
    load_state()
    # mark overdue reminders done once they've been seen
    for r in STATE["reminders"]:
        try:
            if not r.get("done") and datetime.fromisoformat(r["when"]) <= datetime.now():
                r["notified"] = r.get("notified", False)
        except Exception:  # noqa: BLE001
            pass
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    ok, name = model_status()
    print(f"Beast Assist web UI  →  http://localhost:{PORT}")
    print(f"  engine : {'loaded from offline-assistant/' if ENGINE else 'MISSING'}")
    print(f"  model  : {name or 'not connected'} ({MODEL_URL})")
    if not ok:
        print("  (everything except questions still works — start llama-server to enable chat)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")


if __name__ == "__main__":
    main()
