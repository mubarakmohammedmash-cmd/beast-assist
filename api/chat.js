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
const ROUTES = {
  auto: [
    { p: 'openrouter', m: 'google/gemini-2.5-flash-lite' },
    { p: 'openrouter', m: 'x-ai/grok-4.3' },
    { p: 'openrouter', m: 'google/gemini-2.5-flash-lite:online' },
    { p: 'google' },
    { p: 'grok' },
  ],
  fast: [{ p: 'openrouter', m: 'google/gemini-2.5-flash-lite' }, { p: 'google' }],
  gemini: [{ p: 'openrouter', m: 'google/gemini-2.5-flash-lite' }, { p: 'google' }],
  grok: [{ p: 'openrouter', m: 'x-ai/grok-4.3' }, { p: 'grok' }],
};

// Time-sensitive wording means the plain model will refuse or go stale, so the
// web-grounded variant is tried first. ":online" is OpenRouter's search plugin.
const TIMEY = /\b(today|tonight|now|current(ly)?|latest|news|right now|this (week|month|year)|exchange rate|how much is|price of|score|who is the|still|as of)\b/i;
function routesFor(route, text) {
  const base = ROUTES[route] || ROUTES.auto;
  if (!TIMEY.test(text)) return base;
  return [
    { p: 'openrouter', m: 'google/gemini-2.5-flash-lite:online' },
    { p: 'openrouter', m: 'x-ai/grok-4.3' },
  ].concat(base.filter(a => a.p !== 'openrouter'));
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
  const head = [
    'You are Beast AI, a direct, warm assistant running on the user\'s Android phone.',
    'Your answers are read aloud, so write plain short sentences. No headings. No bullet spam unless asked.',
    'Never invent a number. If a fact is in LIVE DATA below, use it exactly and mention when it was updated.',
  ];
  if (hasLiveNumbers) head.push('LIVE DATA is present: it is fresher than anything you were trained on. ' +
    'Give the figure straight away in the first sentence. Do NOT reply that you cannot access real-time ' +
    'information — it is right here in front of you.');
  return head.join(' ') + (live && live.length ? '\n\nLIVE DATA:\n' + live.join('\n') : '');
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
  const stream = body.stream !== false;
  const route = ROUTES[body.route] ? body.route : 'auto';
  const wantsVision = messages.some(m => Array.isArray(m.content) &&
    m.content.some(p => p.type === 'image_url'));

  // plain text of the latest user turn, for the live-data lookups
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  const askText = !lastUser ? '' : (typeof lastUser.content === 'string'
    ? lastUser.content
    : (lastUser.content || []).filter(p => p.type === 'text').map(p => p.text).join(' '));

  const live = askText ? await gatherLiveData(askText) : [];
  const hasNumbers = live.some(l => /exchange rates|crypto prices|Weather right now/.test(l));
  const systemNote = { role: 'system', content: composerPrompt(live, hasNumbers) };
  const outbound = [systemNote].concat(messages);

  const problems = [];
  for (const attempt of routesFor(route, askText)) {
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
          max_tokens: 1600,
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

    res.setHeader('X-Beast-Provider', prov.label);
    res.setHeader('X-Beast-Model', model);

    if (!stream) {
      const data = await upstream.text();
      res.setHeader('Content-Type', 'application/json');
      res.status(200).send(data);
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('X-Accel-Buffering', 'no');
    res.status(200);
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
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
