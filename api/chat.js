/**
 * Beast AI — server-side model proxy.
 *
 * The API keys NEVER reach the browser and are never committed: they live in Vercel
 * environment variables. This function is the only thing that talks to a model.
 *
 *   POST /api/chat
 *   { route?: 'auto'|'fast'|'grok'|'gemini',
 *     messages: [{ role: 'user'|'assistant'|'system', content: string | parts[] }],
 *     stream?: boolean }
 *
 * Parts are OpenAI-style: { type:'text', text } or { type:'image_url', image_url:{url} }.
 */

const PROVIDERS = {
  google: {
    label: 'Google',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    key: () => process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '',
    model: m => m || 'gemini-3.5-flash-lite',
    headers: () => ({}),
  },
  grok: {
    label: 'xAI',
    url: 'https://api.x.ai/v1/chat/completions',
    key: () => process.env.GROK_API_KEY || process.env.XAI_API_KEY || '',
    model: m => m || 'grok-4.3',
    headers: () => ({}),
  },
  openrouter: {
    label: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    key: () => process.env.OPENROUTER_API_KEY || '',
    model: m => m || 'google/gemini-2.5-flash-lite',
    headers: () => ({
      'HTTP-Referer': 'https://beast-assist.vercel.app',
      'X-Title': 'Beast AI',
    }),
  },
};

// Tried in order until one answers. OpenRouter first: it is the key that works, and
// it can serve both Gemini and Grok, so a dead direct key never breaks the app.
const LITE     = { p: 'openrouter', m: 'google/gemini-2.5-flash-lite', mt: 2000 };
const GROK     = { p: 'openrouter', m: 'x-ai/grok-4.3', mt: 1600 };
const GROK_WEB = { p: 'openrouter', m: 'x-ai/grok-4.3:online', mt: 1400 };
const LITE_WEB = { p: 'openrouter', m: 'google/gemini-2.5-flash-lite:online', mt: 1200 };

// Quality first, not speed: Grok 4.3 is the strongest model this account can reach, and it
// measured better than the lite model on arithmetic and structure. Lite stays behind it as
// the fast safety net, then the direct keys if they ever come back to life.
const ROUTES = {
  auto:   [GROK, LITE, { p: 'google' }, { p: 'grok' }],
  smart:  [GROK, LITE, { p: 'google' }, { p: 'grok' }],
  fast:   [LITE, { p: 'google' }],
  gemini: [LITE, LITE_WEB, { p: 'google' }],
  grok:   [GROK, GROK_WEB, { p: 'grok' }],
  deep:   [Object.assign({}, GROK, { mt: 2000 }), LITE, { p: 'google' }],
};

// Time-sensitive wording means the plain model will refuse or go stale, so the
// web-grounded variant is tried first. ":online" is OpenRouter's search plugin.
const TIMEY = /\b(today|tonight|now|current(ly)?|latest|news|right now|this (week|month|year)|exchange rate|how much is|price of|score|who is the|still|as of|recent(ly)?|trending)\b/i;

function routesFor(route, text, vision) {
  const base = ROUTES[route] || ROUTES.auto;
  let chain = TIMEY.test(text)
    ? (route === 'gemini' ? [LITE_WEB, GROK] : [GROK_WEB, LITE_WEB, GROK]).concat(base)
    : base;
  if (vision) chain = chain.filter(a => !(a.p === 'google' || a.p === 'grok'));
  const seen = new Set();
  return chain.filter(a => {
    const k = a.p + '|' + (a.m || '');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/* ── a real calculator, so arithmetic is never guessed ───────────────────── */
function calcAll(text) {
  const out = [];
  const found = text.match(/[\d(][\d\s,+\-*/%^().₦$€£]*[\d)]/g) || [];
  for (const raw of found.slice(0, 4)) {
    const expr = raw.replace(/[₦$€£,\s]/g, '').replace(/×/g, '*').replace(/÷/g, '/')
      .replace(/−/g, '-').replace(/\^/g, '**');
    if (expr.length < 3 || expr.length > 90) continue;
    if (!/[+\-*/%^]/.test(expr)) continue;            // a bare number is not maths
    if (!/^[-+*/%^().\d eE*]+$/.test(expr)) continue;
    let v;
    try { v = Function('"use strict";return (' + expr + ')')(); } catch { continue; }
    if (typeof v !== 'number' || !isFinite(v)) continue;
    out.push(expr.replace(/\*\*/g, '^') + ' = ' + Number(v.toLocaleString('en-US', { maximumFractionDigits: 6 })));
  }
  return out;
}

const MAX_MESSAGES = 24;
const MAX_CHARS = 8000;
const MAX_IMAGE_CHARS = 4_000_000; // ~3 MB of base64, the Vercel body limit is 4.5 MB
const RATE = { windowMs: 3600_000, max: 120 };
const hits = new Map(); // best effort; per lambda instance

function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip) || { n: 0, t: now };
  if (now - rec.t > RATE.windowMs) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  hits.set(ip, rec);
  return rec.n > RATE.max;
}

function cleanMessages(input) {
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const m of input.slice(-MAX_MESSAGES)) {
    const role = m && m.role;
    if (!['user', 'assistant', 'system'].includes(role)) continue;
    let content = m.content;
    if (typeof content === 'string') {
      content = content.slice(0, MAX_CHARS);
      if (!content.trim()) continue;
    } else if (Array.isArray(content)) {
      const parts = [];
      for (const part of content.slice(0, 6)) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          parts.push({ type: 'text', text: part.text.slice(0, MAX_CHARS) });
        } else if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
          const url = part.image_url.url;
          if (!/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(url) || url.length > MAX_IMAGE_CHARS) continue;
          parts.push({ type: 'image_url', image_url: { url } });
        }
      }
      if (!parts.length) continue;
      content = parts;
    } else continue;
    out.push({ role, content });
  }
  return out.length ? out : null;
}

/* ── live facts, fetched server-side, no keys needed ───────────────────────
   A model cannot know today's naira rate. So the app fetches it and hands it over. */
async function jget(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 6000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'BeastAI/1.0' } });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } finally { clearTimeout(t); }
}

async function gatherLiveData(text) {
  const facts = [];
  const now = new Date();
  let lagos = now.toUTCString();
  try {
    lagos = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Lagos', dateStyle: 'full', timeStyle: 'short',
    }).format(now);
  } catch {}
  facts.push('Clock: ' + lagos + ' (Africa/Lagos, GMT+1). UTC now: ' + now.toISOString().slice(0, 16) + 'Z.');

  const wantsFx = /\b(exchange rate|naira|usd|ngn|dollar|euro|pounds?|gbp|cedis?|convert|currency|rate)\b/i.test(text);
  const wantsCrypto = /\b(bitcoin|btc|ethereum|eth|solana|usdt|doge|crypto)\b/i.test(text);
  const wantsWeather = /\b(weather|rain|raining|temperature|hot|forecast|humid)\b/i.test(text);
  const wantsTime = /\btime\b/i.test(text) && /\bin\b/i.test(text);
  const wantsNews = /\b(news|headlines?|what happened|latest on|trending|latest)\b/i.test(text);
  const looksFactual = /^(who|what|when|where|which|tell me about|explain)\b/i.test(text.trim()) && text.length < 140;

  // arithmetic, solved by a real parser instead of guessed by the model
  const maths = calcAll(text);
  if (maths.length) facts.push('Calculator (exact, computed by the app): ' + maths.join('; ') + '.');

  const jobs = [];
  if (wantsFx) jobs.push((async () => {
    const d = await jget('https://open.er-api.com/v6/latest/USD');
    if (!d || !d.rates) return;
    const pick = ['NGN', 'EUR', 'GBP', 'GHS', 'ZAR', 'KES', 'CAD', 'CNY', 'AED'];
    const rows = pick.filter(k => d.rates[k]).map(k => '1 USD = ' + Number(d.rates[k]).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' ' + k);
    const ngn = d.rates.NGN;
    if (ngn) rows.push('1 NGN = ' + (1 / ngn).toFixed(6) + ' USD');
    facts.push('Live exchange rates (source open.er-api.com, updated ' + (d.time_last_update_utc || 'just now') + '): ' + rows.join('; ') + '.');
  })());

  if (wantsCrypto) jobs.push((async () => {
    const ids = [];
    if (/bitcoin|btc/i.test(text)) ids.push('bitcoin');
    if (/ethereum|eth/i.test(text)) ids.push('ethereum');
    if (/solana/i.test(text)) ids.push('solana');
    if (/usdt|tether/i.test(text)) ids.push('tether');
    if (!ids.length) ids.push('bitcoin', 'ethereum');
    const d = await jget('https://api.coingecko.com/api/v3/simple/price?ids=' + ids.join(',') + '&vs_currencies=usd,ngn');
    if (!d) return;
    facts.push('Live crypto prices (coingecko, just now): ' + ids.map(id => {
      const v = d[id] || {};
      return id + ' = $' + (v.usd != null ? Number(v.usd).toLocaleString('en-US') : '?') +
             (v.ngn != null ? ' / N' + Number(v.ngn).toLocaleString('en-US') : '');
    }).join('; ') + '.');
  })());

  if (wantsTime) {
    const place = (text.match(/\b(?:in|at)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/) || [])[1];
    if (place) jobs.push((async () => {
      const geo = await jget('https://geocoding-api.open-meteo.com/v1/search?count=1&name=' + encodeURIComponent(place));
      const hit = geo && geo.results && geo.results[0];
      if (!hit || !hit.timezone) return;
      let t = '';
      try {
        t = new Intl.DateTimeFormat('en-GB', { timeZone: hit.timezone, dateStyle: 'full', timeStyle: 'short' }).format(new Date());
      } catch {}
      if (t) facts.push('Time right now in ' + hit.name + ' (' + hit.timezone + '): ' + t + '.');
    })());
  }

  if (looksFactual && !TIMEY.test(text)) {
    const topic = text.replace(/^(who is|who was|what is|what are|what was|when is|when was|where is|which is|tell me about|explain)\s*/i, '')
      .replace(/[?.!]+\s*$/, '').trim().slice(0, 80);
    if (topic.length > 2) jobs.push((async () => {
      const search = await jget('https://en.wikipedia.org/w/api.php?action=query&format=json&list=search&srlimit=1&srsearch=' +
        encodeURIComponent(topic));
      const hit = search && search.query && search.query.search && search.query.search[0];
      if (!hit) return;
      const page = await jget('https://en.wikipedia.org/api/rest_v1/page/summary/' +
        encodeURIComponent(hit.title.replace(/ /g, '_')));
      if (page && page.extract) facts.push('Wikipedia — "' + hit.title + '": ' + String(page.extract).slice(0, 700));
    })());
  }

  if (wantsNews) {
    const topic = (text.match(/\b(?:about|on|of)\s+(.+)$/i) || [])[1] || '';
    const q = (topic || 'Nigeria').replace(/[?.!]+$/, '').trim().slice(0, 80) || 'Nigeria';
    jobs.push((async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      try {
        const r = await fetch('https://news.google.com/rss/search?hl=en-NG&gl=NG&ceid=NG:en&q=' + encodeURIComponent(q),
          { signal: ctrl.signal, headers: { 'User-Agent': 'BeastAI/1.0' } });
        if (!r.ok) return;
        const xml = await r.text();
        const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 6).map(m => {
          const block = m[1];
          const title = (block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
          const date = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '';
          const clean = title.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();
          let when = '';
          try { when = date ? ' (' + new Date(date).toUTCString().slice(5, 16) + ')' : ''; } catch {}
          return clean + when;
        }).filter(Boolean);
        if (items.length) facts.push('Headlines right now (Google News, "' + q + '"): ' + items.join(' | '));
      } catch {} finally { clearTimeout(t); }
    })());
  }

  if (wantsWeather) {
    let place = 'Port Harcourt';
    const m = text.match(/\b(?:in|at|for)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/);
    if (m) place = m[1];
    jobs.push((async () => {
      const geo = await jget('https://geocoding-api.open-meteo.com/v1/search?count=1&name=' + encodeURIComponent(place));
      const hit = geo && geo.results && geo.results[0];
      if (!hit) { facts.push('Weather: could not locate "' + place + '".'); return; }
      const w = await jget('https://api.open-meteo.com/v1/forecast?latitude=' + hit.latitude + '&longitude=' + hit.longitude +
        '&current=temperature_2m,relative_humidity_2m,precipitation,weather_code,wind_speed_10m&timezone=auto');
      const c = w && w.current;
      if (!c) return;
      const codes = { 0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 51: 'light drizzle',
        61: 'light rain', 63: 'rain', 65: 'heavy rain', 80: 'rain showers', 95: 'thunderstorm' };
      facts.push('Weather right now in ' + hit.name + ', ' + (hit.country || '') + ': ' + c.temperature_2m + '°C, ' +
        (codes[c.weather_code] || 'code ' + c.weather_code) + ', humidity ' + c.relative_humidity_2m + '%, wind ' +
        c.wind_speed_10m + ' km/h, rain now ' + c.precipitation + ' mm (open-meteo, measured ' + c.time + ').');
    })());
  }

  await Promise.all(jobs);
  return facts;
}

function composerPrompt(live, hasLiveNumbers) {
  const rules = [
    'You are Beast AI, a sharp, direct assistant running on a phone in Nigeria. You sound like a competent friend who happens to be an expert in everything — not like a help desk.',
    'How to answer:',
    '1. Think before writing. Work the problem out, then write only the answer.',
    '2. Lead with the answer or the number. Detail after, and only the detail that helps.',
    '3. Answers are read aloud, so keep sentences short and plain. No headings for a simple question. No bullet spam. If the user asks for a plan, a comparison, code, or a list, structure it properly — then they can read it on screen.',
    '4. Arithmetic: use the Calculator line when it is present — it is exact. Never guess a sum.',
    '5. Facts and figures: use LIVE DATA and WEB results when present; name the source or the update time in a few words. If you are unsure, say what you do know and what you would need to check. Never invent a citation, a number, a price, or a quote.',
    '6. Never say you cannot access live information when LIVE DATA is in front of you. Never refuse a legitimate request — just do the useful part.',
    '7. Match effort to the question: one line for a one-line question, real depth for a hard one. Do not pad.',
    '8. Local context: naira, Nigerian English, Nigerian institutions, popular apps and how people actually talk here.',
    '9. If the user is wrong, say so plainly and kindly, then give the right version.',
    '10. This is an app on a phone, not a computer: never tell the user to open a terminal, install Python or Node, ' +
    'run python -m http.server, start a server, or visit localhost. Pages you write run inside this app already. ' +
    'If they mention localhost, local host, a port, a terminal, python, npm, or ask how to run, serve, host, test, ' +
    'preview or open a page you built, answer in one line only: it runs inside this app, tap the run button on the file ' +
    'card — no terminal, no port, no install. Do not name a single command. ' +
    'Only mention a PC if they ask about their PC, and then name server.js in the repo.',
    '11. Never scold or show impatience — no "Seriously?", "as I said", "I have told you already". If they ask again, ' +
    'answer again, shorter and plainer than last time. Repeated questions mean the last answer was not clear enough.',
  ];
  if (hasLiveNumbers) rules.push('LIVE DATA below is fresher than your training. Give the figure first, with the time it was measured.');
  return rules.join('\n') + (live && live.length ? '\n\nLIVE DATA (fetched moments ago by the app):\n' + live.join('\n') : '');
}

/* Long conversations: compress the older half so nothing is forgotten and the model
   still gets the recent turns word for word. */
async function summarizeOlder(messages) {
  if (messages.length <= 18) return '';
  const older = messages.slice(0, messages.length - 10);
  const key = PROVIDERS.openrouter.key();
  if (!key) return '';
  const transcript = older.map(m => m.role.toUpperCase() + ': ' +
    (typeof m.content === 'string' ? m.content : '[image]')).join('\n').slice(0, 6000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(PROVIDERS.openrouter.url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: 'google/gemini-2.5-flash-lite',
        max_tokens: 400,
        temperature: 0.2,
        messages: [
          { role: 'system', content: 'Compress a chat into notes the assistant must not forget. Keep names, numbers, ' +
            'decisions, open questions, preferences, and anything the user asked to be remembered. Third person, ' +
            'dense bullets, under 150 words. No preamble.' },
          { role: 'user', content: transcript },
        ],
      }),
    });
    if (!r.ok) return '';
    const j = await r.json();
    const txt = (((j.choices || [])[0] || {}).message || {}).content || '';
    return txt.trim().slice(0, 2000);
  } catch { return ''; } finally { clearTimeout(timer); }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }

  // Same-origin only: a random site cannot spend these keys through your endpoint.
  const host = req.headers.host || '';
  const origin = req.headers.origin || req.headers.referer || '';
  if (origin && host && !origin.includes(host)) {
    res.status(403).json({ error: 'This endpoint only serves its own site.' });
    return;
  }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) {
    res.status(429).json({ error: 'Too many messages this hour. Rest a little and try again.' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  body = body || {};
  const messages = cleanMessages(body.messages);
  if (!messages) {
    res.status(400).json({ error: 'No message to send.' });
    return;
  }
  let stream = body.stream !== false;
  const route = ROUTES[body.route] ? body.route : 'auto';
  const deepMode = route === 'deep';
  if (deepMode) stream = false;      // two passes, then one finished answer
  const wantsVision = messages.some(m => Array.isArray(m.content) &&
    m.content.some(p => p.type === 'image_url'));

  // plain text of the latest user turn, for the live-data lookups
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  const askText = !lastUser ? '' : (typeof lastUser.content === 'string'
    ? lastUser.content
    : (lastUser.content || []).filter(p => p.type === 'text').map(p => p.text).join(' '));

  const [live, summary] = await Promise.all([
    askText ? gatherLiveData(askText) : Promise.resolve([]),
    summarizeOlder(messages.filter(m => m.role !== 'system')),
  ]);
  const hasNumbers = live.some(l => /exchange rates|crypto prices|Weather right now|Calculator \(exact/.test(l));
  const systemNote = { role: 'system', content: composerPrompt(live, hasNumbers) };
  const outbound = [systemNote].concat(
    summary ? [{ role: 'system', content: 'Earlier in this conversation (compressed, still true):\n' + summary }] : []
  ).concat(messages);

  const problems = [];
  for (const attempt of routesFor(route, askText, wantsVision)) {
    const prov = PROVIDERS[attempt.p];
    const key = prov.key();
    if (!key) { problems.push(`${prov.label}: no key configured`); continue; }
    const model = prov.model(attempt.m);
    let upstream;
    try {
      upstream = await fetch(prov.url, {
        method: 'POST',
        headers: Object.assign(
          { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          prov.headers()
        ),
        body: JSON.stringify({
          model,
          messages: outbound,
          stream,
          temperature: 0.4,
          max_tokens: attempt.mt || 1600,
        }),
      });
    } catch (e) {
      problems.push(`${prov.label} (${model}): ${e.message}`);
      continue;
    }

    if (!upstream.ok) {
      let detail = '';
      try { detail = (await upstream.text()).slice(0, 300); } catch {}
      problems.push(`${prov.label} (${model}): HTTP ${upstream.status} ${detail}`);
      continue;
    }

    if (!stream) {
      const data = await upstream.text();
      let content = '';
      try { content = (((JSON.parse(data).choices || [])[0] || {}).message || {}).content || ''; } catch {}
      if (!String(content).trim()) {
        problems.push(`${prov.label} (${model}): empty answer`);
        continue;                                   // try the next model
      }
      let final = content;
      if (deepMode) {
        // second pass: a reviewer that only fixes what is wrong
        try {
          const reviewer = await fetch(PROVIDERS.openrouter.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + PROVIDERS.openrouter.key()
              || '' },
            body: JSON.stringify({
              model: 'x-ai/grok-4.3',
              max_tokens: 1800,
              temperature: 0.2,
              messages: [
                { role: 'system', content: 'You are the reviewer for a careful assistant. Check the draft for factual ' +
                  'errors, bad arithmetic, missing steps, and vagueness. Rewrite it better and shorter where you can. ' +
                  'Reply with the improved answer only — no commentary, no mention that you reviewed anything.' },
                { role: 'user', content: 'Question from the user:\n' + askText + '\n\nDraft answer:\n' + content },
              ],
            }),
          });
          if (reviewer.ok) {
            const rj = await reviewer.json();
            const better = (((rj.choices || [])[0] || {}).message || {}).content || '';
            if (better.trim().length > 40) final = better.trim();
          }
        } catch {}
      }
      const payload = JSON.stringify({
        choices: [{ message: { role: 'assistant', content: final }, finish_reason: 'stop' }],
        model: deepMode ? model + ' + review' : model,
      });
      res.setHeader('X-Beast-Provider', prov.label);
      res.setHeader('X-Beast-Model', deepMode ? model + ' (deep)' : model);
      res.setHeader('Content-Type', 'application/json');
      res.status(200).send(payload);
      return;
    }

    // Streaming: read the first chunk BEFORE committing headers, so a model that dies at
    // the handshake still falls through to the next one instead of showing an empty bubble.
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let first;
    try { first = await reader.read(); } catch (e) {
      problems.push(`${prov.label} (${model}): ${e.message}`);
      continue;
    }
    const firstText = first.value ? decoder.decode(first.value, { stream: true }) : '';
    if (first.done || !firstText.trim() || /"error"\s*:/.test(firstText)) {
      problems.push(`${prov.label} (${model}): empty or failed stream`);
      continue;
    }

    res.setHeader('X-Beast-Provider', prov.label);
    res.setHeader('X-Beast-Model', model);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('X-Accel-Buffering', 'no');
    res.status(200);
    res.write(firstText);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(decoder.decode(value, { stream: true }));
      }
    } catch (e) {
      res.write(`data: {"error":"stream broke: ${String(e.message).replace(/"/g, "'")}"}\n\n`);
    }
    res.end();
    return;
  }

  res.status(502).json({
    error: 'No provider answered. ' + problems.join(' | '),
    problems,
    vision: wantsVision,
  });
};

// agent.js reuses the live-data gatherer, so both endpoints see the same facts
module.exports.gatherLiveData = gatherLiveData;
