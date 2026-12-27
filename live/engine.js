/* Beast Assist — rules engine, JavaScript port of offline-assistant/assistant.py
 * (rule_intent, parse_when, strip_time, tidy_title).
 * No dependencies, no network. Works in a browser and in node (for testing).
 */
const BeastEngine = (() => {
  const NUM_WORDS = {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
    eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40,
    "forty five": 45, sixty: 60, half: 30, quarter: 15,
  };
  const WEEKDAYS = { monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4, saturday: 5, sunday: 6 };
  const PART_HOUR = { morning: 8, afternoon: 14, evening: 19, night: 20 };

  const _num = tok => {
    tok = String(tok).trim().toLowerCase();
    if (/^\d+$/.test(tok)) return parseInt(tok, 10);
    return NUM_WORDS[tok];
  };
  const pad2 = n => String(n).padStart(2, "0");
  const pyWeekday = d => (d.getDay() + 6) % 7;          // Python: Monday == 0

  /* parseWhen(text, now) -> {when: Date|null, spans: string[]} */
  function parseWhen(text, now) {
    now = now || new Date();
    const t = " " + (text || "").toLowerCase().split(/\s+/).filter(Boolean).join(" ") + " ";
    const spans = [];
    let m;

    // 1. pure deltas
    m = t.match(/\bin\s+(\w+(?:\s\w+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)\b/);
    if (m && _num(m[1])) {
      const n = _num(m[1]), unit = m[2], when = new Date(now);
      if (unit.startsWith("sec")) when.setSeconds(when.getSeconds() + n);
      else if (unit.startsWith("min")) when.setMinutes(when.getMinutes() + n);
      else if (unit.startsWith("hour") || unit.startsWith("hr")) when.setHours(when.getHours() + n);
      else if (unit.startsWith("day")) when.setDate(when.getDate() + n);
      else when.setDate(when.getDate() + n * 7);
      return { when, spans: [m[0].trim()] };
    }
    m = t.match(/\bfor\s+(\w+(?:\s\w+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/);
    if (m && _num(m[1])) {
      const n = _num(m[1]), unit = m[2], when = new Date(now);
      if (unit.startsWith("sec")) when.setSeconds(when.getSeconds() + n);
      else if (unit.startsWith("min")) when.setMinutes(when.getMinutes() + n);
      else when.setHours(when.getHours() + n);
      return { when, spans: [m[0].trim()] };
    }

    // 2. day reference
    let daysAhead = 0, haveDay = false;
    m = t.match(/\b(tomorrow|today|tonight)\b/);
    if (m) {
      haveDay = true;
      spans.push(m[1]);
      if (m[1] === "tomorrow") daysAhead = 1;
    }
    if (!haveDay) {
      m = t.match(/\b(?:(next|this)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/);
      if (m) {
        let ahead = (WEEKDAYS[m[2]] - pyWeekday(now) + 7) % 7;
        if (ahead === 0) ahead = 7;
        daysAhead = ahead;
        haveDay = true;
        spans.push(m[0].trim());
      }
    }

    // 3. clock time and part of day
    let part = null;
    const mp = t.match(/\b(morning|afternoon|evening|night)\b/);
    if (mp) { part = mp[1]; spans.push(part); }

    let hour = null, minute = null;
    const mt = t.match(/(\bat\b\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
    if (mt) {
      const rawHh = mt[2], mm = mt[3], mer = mt[4];
      const qualified = Boolean(mt[1] || mm || mer || part);
      if (qualified) {
        hour = parseInt(rawHh, 10);
        minute = mm ? parseInt(mm, 10) : 0;
        if (mer) {
          if (mer.startsWith("p") && hour < 12) hour += 12;
          else if (mer.startsWith("a") && hour === 12) hour = 0;
        } else if (part === "evening" || part === "night" || part === "afternoon") {
          if (hour < 12) hour += 12;
        } else if (t.includes("tonight")) {
          if (hour < 12) hour += 12;
        } else if (part === "morning") {
          /* leave as is */
        } else if (hour >= 1 && hour <= 7) {
          hour += 12;                       // "at 7" almost always means 19:00
        }
        if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) spans.push(mt[0].trim());
      }
    }

    if (hour === null) {
      if (!haveDay && part === null) return { when: null, spans: [] };
      if (part) { hour = PART_HOUR[part]; minute = 0; }
      else { hour = 9; minute = 0; }
    }
    if (hour > 23 || minute > 59) return { when: null, spans: [] };

    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysAhead, hour, minute, 0, 0);
    if (!haveDay && part === null && base <= now) base.setDate(base.getDate() + 1);
    if (!haveDay && part !== null && base <= now) base.setDate(base.getDate() + 1);

    const seen = new Set(), uniq = [];
    for (const sp of spans) {
      const k = sp.toLowerCase();
      if (!seen.has(k)) { seen.add(k); uniq.push(sp); }
    }
    return { when: base, spans: uniq };
  }

  const TIME_TAIL = /\s*\b(at|for|on|by|in|tomorrow|tonight|today|morning|afternoon|evening|night)\b\s*$/i;
  const TITLE_NOISE = /^(add|schedule|book|create|set up|make)\s+(an?\s+)?(appointment|meeting|event)\s*(with|for|about|to)?\s*/i;

  function stripTime(text, spans) {
    let out = text || "";
    for (const span of (spans || [])) {
      if (span) out = out.replace(new RegExp(span.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
    }
    out = out.replace(/\s+/g, " ").trim().replace(/^[ .,-]+|[ .,-]+$/g, "");
    for (let i = 0; i < 4; i++) {
      const nxt = out.replace(TIME_TAIL, "").trim().replace(/^[ .,-]+|[ .,-]+$/g, "");
      if (nxt === out) break;
      out = nxt;
    }
    return out;
  }

  function tidyTitle(text, kind) {
    let out = (text || "").trim();
    out = out.replace(/^(?:remind me|reminder|remind)\b\s*/i, "");
    out = out.replace(/^(?:to|about|that)\b\s*/i, "");
    const m = out.match(TITLE_NOISE);
    if (m) {
      const kindWord = (m[3] || "").toLowerCase();
      const prep = (m[4] || "").toLowerCase();
      const rest = out.slice(m[0].length).replace(/^[ .,-]+|[ .,-]+$/g, "");
      if (rest) out = prep === "with" ? `${kindWord.charAt(0).toUpperCase()}${kindWord.slice(1)} with ${rest}` : rest;
    }
    out = out.trim().replace(/^[ .,-]+|[ .,-]+$/g, "");
    return out ? out.charAt(0).toUpperCase() + out.slice(1) : "";
  }

  /* ruleIntent(text) -> {intent, ...} | null */
  function ruleIntent(text) {
    const t = (text || "").toLowerCase().trim();
    let m;
    if (/^(open|launch|start|go to|goto|switch to|bring up)\b/.test(t)) {
      const target = text.replace(/^(open|launch|start|go to|goto|switch to|bring up)\s+/i, "").trim();
      return { intent: "open", app: target };
    }
    if (/^(call|dial|ring|phone)\b/.test(t))
      return { intent: "call", target: text.replace(/^(call|dial|ring|phone)\s+/i, "").trim() };
    if (/^(text|sms|message)\b/.test(t)) {
      const rest = text.replace(/^(text|sms|message)\s+/i, "");
      m = rest.match(/^(.+?)\s+(?:saying|that|about|to say)\s+(.+)$/i);
      if (m) return { intent: "sms", target: m[1].trim(), message: m[2].trim() };
      return { intent: "sms", target: rest.trim(), message: "" };
    }
    if (/^(email|mail|e-mail)\b/.test(t))
      return { intent: "email", to: "", subject: text, body: text };
    if (/^(remind|reminder)\b/.test(t)) {
      let body = text.replace(/^(?:remind me|reminder|remind)\b\s*/i, "");
      body = body.replace(/^to\b\s*/i, "");
      return { intent: "reminder", title: body.trim() };
    }
    if (/^(set (an )?alarm|wake me|alarm)\b/.test(t)) {
      let body = text.replace(/^(?:set (?:an )?alarm|wake me(?: up)?|alarm)\b\s*/i, "");
      body = body.replace(/^(?:for|at|to)\b\s*/i, "");
      return { intent: "alarm", label: body.trim() || "alarm" };
    }
    if (/^(set (a )?timer|timer|countdown)\b/.test(t)) return { intent: "timer" };
    if ((/^(add|schedule|book|create)\b/.test(t) && /\b(appointment|meeting|event)\b/.test(t)) ||
        /^(appointment|meeting|schedule)\b/.test(t))
      return { intent: "calendar", title: text.trim() };
    if (/^(note|remember|write down|save)\b/.test(t)) {
      let noteText = text.replace(/^(?:note|remember|write down|save)\b\s*/i, "");
      for (let i = 0; i < 2; i++)
        noteText = noteText.replace(/^(?:that|to|remember|note)\b\s*/i, "").trim();
      return { intent: "note", text: noteText };
    }
    // keyword-anywhere routing, for time-first phrasing
    if (/\bremind\b/.test(t))
      return { intent: "reminder", title: text.replace(/\b(?:remind me|remind)\b/gi, " ").trim() };
    if (/\b(appointment|meeting)\b/.test(t) && /\b(set|set up|create|add|book|schedule|arrange)\b/.test(t))
      return { intent: "calendar", title: text.trim() };
    if (/\b(?:set (?:an? )?alarm|wake me)\b/.test(t))
      return { intent: "alarm", label: text.replace(/\b(?:set (?:an? )?alarm|wake me(?: up)?)\b/gi, " ").trim() };
    return null;
  }

  /* "Sun 27 Dec, 05:51" — matches the phone build */
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const humanize = d => `${DAYS[d.getDay()]} ${pad2(d.getDate())} ${MONTHS[d.getMonth()]}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const isoLocal = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

  return { ruleIntent, parseWhen, stripTime, tidyTitle, humanize, isoLocal, _num, NUM_WORDS, WEEKDAYS, PART_HOUR };
})();

if (typeof module !== "undefined" && module.exports) module.exports = BeastEngine;
