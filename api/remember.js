/* Beast AI — learn without being told.
 *
 * POST /api/remember { messages: [{role, content}] }  →  { facts: ["lives in Port Harcourt", ...] }
 *
 * Reads the last few turns and pulls out durable facts about the user — the things a good
 * assistant would remember without being asked. The phone decides what to keep; this
 * function stores nothing.
 */

const KEY = () => process.env.OPENROUTER_API_KEY || '';
const MODEL = 'google/gemini-2.5-flash-lite';

const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const b = hits.get(ip) || { at: now, n: 0 };
  if (now - b.at > 3600_000) { b.at = now; b.n = 0; }
  b.n++;
  hits.set(ip, b);
  return b.n > 240;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const host = req.headers.host || '';
  const origin = req.headers.origin || req.headers.referer || '';
  if (origin && host && !origin.includes(host)) {
    return res.status(403).json({ error: 'This endpoint only serves its own site.' });
  }
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return res.status(429).json({ facts: [] });

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); }
  catch { return res.status(400).json({ error: 'bad json' }); }

  const msgs = (body.messages || []).filter(m => m && (m.role === 'user' || m.role === 'assistant')).slice(-8);
  const said = msgs.filter(m => m.role === 'user').map(m => String(m.content || '')).join('\n').slice(0, 3000);
  if (said.trim().length < 12) return res.json({ facts: [] });

  const key = KEY();
  if (!key) return res.json({ facts: [], error: 'no key' });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + key,
        'HTTP-Referer': 'https://beast-assist.vercel.app',
        'X-Title': 'Beast AI',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 300,
        temperature: 0.1,
        messages: [
          {
            role: 'system',
            content: [
              'You extract durable facts about the user from what they said.',
              'Reply with a JSON array of short third-person facts, at most 4. Example: ["name is Mubarak","lives in Port Harcourt","prefers answers in naira"]',
              'Only lasting facts: name, city, job, family, health, preferences, goals, devices, ongoing projects.',
              'Never include questions, one-off tasks, greetings, numbers from the assistant, or anything private-sounding that they did not state plainly.',
              'If there is nothing durable, reply exactly []. No prose, no code fences.',
            ].join(' '),
          },
          { role: 'user', content: 'What the user said:\n' + said },
        ],
      }),
    });
    if (!r.ok) return res.json({ facts: [] });
    const j = await r.json();
    let txt = (((j.choices || [])[0] || {}).message || {}).content || '';
    txt = txt.replace(/```json|```/g, '').trim();
    const start = txt.indexOf('['), end = txt.lastIndexOf(']');
    if (start === -1 || end === -1) return res.json({ facts: [] });
    let arr;
    try { arr = JSON.parse(txt.slice(start, end + 1)); } catch { return res.json({ facts: [] }); }
    const facts = arr
      .filter(f => typeof f === 'string')
      .map(f => f.replace(/\s+/g, ' ').trim().replace(/^[-•*]\s*/, ''))
      .filter(f => f.length >= 4 && f.length <= 140)
      .slice(0, 4);
    return res.json({ facts });
  } catch {
    return res.json({ facts: [] });
  } finally {
    clearTimeout(timer);
  }
};
