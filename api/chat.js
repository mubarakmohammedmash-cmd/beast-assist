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
    { p: 'google' },
    { p: 'grok' },
  ],
  fast: [{ p: 'openrouter', m: 'google/gemini-2.5-flash-lite' }, { p: 'google' }],
  gemini: [{ p: 'openrouter', m: 'google/gemini-2.5-flash-lite' }, { p: 'google' }],
  grok: [{ p: 'openrouter', m: 'x-ai/grok-4.3' }, { p: 'grok' }],
};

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

  const problems = [];
  for (const attempt of ROUTES[route]) {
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
          messages,
          stream,
          temperature: 0.6,
          max_tokens: 1200,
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
