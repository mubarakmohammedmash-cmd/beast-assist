/**
 * Beast AI — agent mode.
 *
 * The chat endpoint answers questions. This one *does work*: the model plans, calls tools,
 * sees the results, and only then writes the answer — compute, read pages, search, write
 * files and run the code it wrote. Same brain, same keys, but with hands.
 *
 *   POST /api/agent
 *   { messages: [...], stream?: boolean }
 *
 * Tools: run_js, write_file, read_file, list_files, fetch_url, search_web.
 * Files it writes are returned to the phone so they can be saved and opened.
 */

const vm = require('vm');
const { gatherLiveData } = require('./chat.js');

const KEY = () => process.env.OPENROUTER_API_KEY || '';
const URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'x-ai/grok-4.3';
const MAX_STEPS = 4;

const hits = new Map();
function limited(ip, max = 60) {
  const now = Date.now();
  const b = hits.get(ip) || { at: now, n: 0 };
  if (now - b.at > 3600_000) { b.at = now; b.n = 0; }
  b.n++;
  hits.set(ip, b);
  return b.n > max;
}

/* ── tools ─────────────────────────────────────────────────────────────── */
function runJs(code) {
  const logs = [];
  const sandbox = {
    console: { log: (...a) => logs.push(a.map(fmt).join(' ')), error: (...a) => logs.push(a.map(fmt).join(' ')) },
    Math, JSON, Date, Number, String, Boolean, Array, Object, RegExp, Map, Set,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
  };
  const ctx = vm.createContext(sandbox);
  try {
    const value = vm.runInContext(String(code).slice(0, 20000), ctx, { timeout: 3000 });
    return { ok: true, value: fmt(value), logs: logs.slice(0, 40) };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 400), logs: logs.slice(0, 40) };
  }
}
function fmt(v) {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}
/* Some models (Gemini through the OpenRouter shim is the usual one) print the tool call as
   text instead of returning tool_calls:
       tool_code
       print(default_api.run_js(code="return 6*7"))
   That text must never reach the phone as the answer. Either recover the call and actually
   run it, or throw the text away and ask again in plain words. */
const LEAK = /tool_code|default_api\.|<\|?tool_call|\brecipient=|^\s*print\(\s*default_api/im;
function leaked(text) { return LEAK.test(String(text || '')); }

const unesc = t => String(t).replace(/\\(u[0-9a-fA-F]{4}|.)/g, (m, c) =>
  c[0] === 'u' ? String.fromCharCode(parseInt(c.slice(1), 16))
    : ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', "'": "'", '\\': '\\' }[c] || c));

function parseLeakedCall(text) {
  const s = String(text || '');
  const head = s.match(/default_api\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
  if (!head) return null;
  let i = head.index + head[0].length, depth = 1, quote = '', out = '';
  for (; i < s.length && depth > 0; i++) {
    const ch = s[i];
    if (quote) { out += ch; if (ch === '\\') { out += s[++i] || ''; } else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { depth--; if (!depth) break; }
    out += ch;
  }
  const args = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(-?\d+(?:\.\d+)?)|(true|false|null))/g;
  let a;
  while ((a = re.exec(out))) {
    if (a[4] != null) args[a[1]] = Number(a[4]);
    else if (a[5] != null) args[a[1]] = a[5] === 'true' ? true : a[5] === 'false' ? false : null;
    else args[a[1]] = unesc(a[2] != null ? a[2] : a[3]);
  }
  return Object.keys(args).length || out.trim() === '' ? { name: head[1], args } : null;
}

function stripHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}
async function fetchUrl(url, ms = 9000) {
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'only http(s) URLs' };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 BeastAI/1.0' } });
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
    const type = String(r.headers.get('content-type') || '');
    const body = (await r.text()).slice(0, 400000);
    const text = /json|text\/plain/.test(type) ? body : stripHtml(body);
    return { ok: true, url, text: text.slice(0, 7000) };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  } finally { clearTimeout(t); }
}
async function searchWeb(q) {
  // OpenRouter's ":online" model does the searching; we just relay what it finds.
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(URL, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY() },
      body: JSON.stringify({
        model: 'google/gemini-2.5-flash-lite:online', max_tokens: 700, temperature: 0.1,
        messages: [
          { role: 'system', content: 'Search the web and report. Give up to 5 findings, each one line: ' +
            'fact — source name — url. Only what you actually found. No preamble.' },
          { role: 'user', content: q },
        ],
      }),
    });
    if (!r.ok) return { ok: false, error: 'search HTTP ' + r.status };
    const j = await r.json();
    const txt = (((j.choices || [])[0] || {}).message || {}).content || '';
    return txt.trim() ? { ok: true, results: txt.trim().slice(0, 4000) } : { ok: false, error: 'nothing found' };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  } finally { clearTimeout(t); }
}

const TOOLS = [
  { type: 'function', function: {
    name: 'run_js',
    description: 'Run JavaScript and get the value back. Use it for ALL maths and to test code you write.',
    parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } } },
  { type: 'function', function: {
    name: 'write_file',
    description: 'Create a complete file for the user (html, css, js, json, md, txt, py).',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: {
    name: 'read_file',
    description: 'Read a file you wrote earlier.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: {
    name: 'fetch_url',
    description: 'Download a web page or API response as text.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: {
    name: 'search_web',
    description: 'Search the live web for anything recent or factual.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
];
const COMPACT_TOOLS = [TOOLS[0], TOOLS[1], TOOLS[4]];

const SYSTEM = [
  'You are Beast AI in agent mode: you do the work instead of describing it.',
  'Loop: think, call a tool, read the result, repeat. Then answer.',
  'Rules that make you useful:',
  '- Never do arithmetic in your head. Call run_js. Never state a number you did not compute or read.',
  '- Asked for an app, a page, a script or a fix: write the complete file with write_file, then run its logic with run_js to prove it works, fix it, and only then answer.',
  '- Asked about the world: search_web or fetch_url the source before answering. Name the source.',
  '- Read what a tool returns before deciding the next step. If a tool fails, try a different approach instead of repeating it.',
  '- Two calls of the same tool is enough. After that, write the answer with what you have.',
  '- You get four tool steps in total. Spend them and then answer.',
  '- When you deliver files, say in one line what each file is. It runs inside the app: the phone ' +
  'mounts the page or script straight on screen, so never tell the user to open a website, follow a ' +
  'link, or search the web for what you have just built.',
  '- Anything you can build, build. Do not hand back a link to a website or a search result as the answer.',
  '- Write the final answer plainly and briefly; it may be read aloud. No tool-call narration, no JSON.',
  '- If you cannot finish, say exactly what you tried and what is missing. Never invent success.',
  '- This runs on a phone: never instruct the user to open a terminal, install Python/Node, run a local server or ' +
  'visit localhost. Delivered pages run inside the app by themselves.',
  '- Never scold, never say "Seriously?" or "I already told you". Answer again, better.',
].join('\n');

/* ── the loop ──────────────────────────────────────────────────────────── */
/* Same three providers the chat route uses. OpenRouter holds the good models, but it is out of
   credits ("this account never purchased credits" — HTTP 402), so the direct Google and xAI keys
   are what actually answer. Without this ladder the agent could not call a single tool and every
   build came back empty. All three speak the OpenAI schema, tools included. */
const PROVIDERS = {
  openrouter: {
    label: 'OpenRouter', url: 'https://openrouter.ai/api/v1/chat/completions',
    key: () => process.env.OPENROUTER_API_KEY || '',
    headers: () => ({ 'HTTP-Referer': 'https://beast-assist.vercel.app', 'X-Title': 'Beast AI' }),
  },
  google: {
    label: 'Google', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    key: () => process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '',
    headers: () => ({}),
  },
  grok: {
    label: 'xAI', url: 'https://api.x.ai/v1/chat/completions',
    key: () => process.env.GROK_API_KEY || process.env.XAI_API_KEY || '',
    headers: () => ({}),
  },
};

async function callModel(messages, opts) {
  const o = opts || {};
  const wantTools = o.tools !== false;
  const mt = o.mt || 0;
  const plan = !wantTools
    ? [
        { p: 'openrouter', m: 'google/gemini-2.5-flash-lite', mt: mt || 1600 },
        { p: 'google', m: 'gemini-3.5-flash-lite', mt: mt || 1600 },
        { p: 'google', m: 'gemini-3.5-flash-lite', mt: Math.max(1200, mt) },
        { p: 'grok', m: 'grok-4.3', mt: mt || 1600 },
        { p: 'openrouter', m: 'google/gemini-2.5-flash-lite', mt: 800 },
      ]
    : [
        { p: 'openrouter', m: 'x-ai/grok-4.3', mt: 900, tools: TOOLS },
        { p: 'openrouter', m: 'google/gemini-2.5-flash-lite', mt: 650, tools: COMPACT_TOOLS },
        { p: 'google', m: 'gemini-3.5-flash-lite', mt: 900, tools: TOOLS },
        { p: 'grok', m: 'grok-4.3', mt: mt || 900, tools: COMPACT_TOOLS },
      ];

  let lastError = '';
  for (const step of plan) {
    const prov = PROVIDERS[step.p];
    const key = prov.key();
    if (!key) { lastError = prov.label + ': no key configured'; continue; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 70000);
    try {
      const payload = { model: step.m, messages, max_tokens: step.mt, temperature: 0.2 };
      if (step.tools && step.tools.length) { payload.tools = step.tools; payload.tool_choice = 'auto'; }
      const r = await fetch(prov.url, {
        method: 'POST', signal: ctrl.signal,
        headers: Object.assign({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, prov.headers()),
        body: JSON.stringify(payload),
      });
      const raw = await r.text();
      if (r.ok) {
        const j = JSON.parse(raw);
        const m = ((j.choices || [])[0] || {}).message;
        if (m && (m.tool_calls || String(m.content || '').trim())) {
          return { message: m, model: prov.label + ' ' + step.m,
                   finish: (((j.choices || [])[0] || {}).finish_reason) || '' };
        }
        lastError = prov.label + ' ' + step.m + ': empty message';
        continue;
      }
      lastError = prov.label + ' ' + step.m + ': HTTP ' + r.status + ' ' + raw.slice(0, 120);
      if (r.status === 429) await new Promise(d => setTimeout(d, 600));
    } catch (e) {
      lastError = prov.label + ' ' + step.m + ': ' + String(e.message || e).slice(0, 120);
    } finally { clearTimeout(timer); }
  }
  return { error: lastError };
}

/* When the tool loop is refused (an account at $0 credits cannot make tool calls), a build
   request would otherwise return no file at all. One plain completion — the same call the
   working /api/chat route makes — can still write the file, and the phone runs it in the page. */
const BUILDY = /\b(build|make me|create|write)\b[\s\S]{0,60}\b(file|page|app|site|website|html|script|program|game|calculator|tool|bot|form|timer|converter|tracker|dashboard)\b/i;

/* A file that fetches a font, a CDN script or an image from the internet is not a file that runs
   on a phone with no connection. Everything external is removed, and a file that was cut off by
   the token limit is reported so the caller can ask again for a smaller one. */
function offlineSafe(html) {
  return String(html)
    .replace(/<link\b[^>]*href=["']https?:\/\/[^"']*["'][^>]*>/gi, '')
    .replace(/<script\b[^>]*src=["']https?:\/\/[^"']*["'][^>]*>\s*<\/script>/gi, '')
    .replace(/@import\s+url\(\s*["']?https?:\/\/[^)]*\)\s*;?/gi, '')
    .replace(/\s*url\(\s*["']?https?:\/\/[^)]*\)/gi, '')
    .replace(/<img\b([^>]*)src=["']https?:\/\/[^"']*["']/gi, '<img$1src=""');
}
function looksCutOff(html) {
  const t = String(html || '').trim();
  if (!/<!doctype html|<html/i.test(t)) return false;
  return !/<\/html>\s*$/i.test(t);
}

function parseWrittenFile(text) {
  const s = String(text || '');
  const named = s.match(/FILENAME:\s*([A-Za-z0-9._\/-]+)/i);
  const fenced = s.match(/```[a-zA-Z0-9]*\r?\n([\s\S]*?)```/) || s.match(/```([\s\S]*?)```/);
  let body = fenced ? fenced[1] : '';
  if (!body) {
    const at = s.search(/FILENAME:/i);
    body = at >= 0 ? s.slice(s.indexOf('\n', at) + 1) : '';
  }
  body = String(body).replace(/^\s*\n+/, '').trim();
  if (body.length < 20) return null;
  const isHtml = /<!doctype html|<html|<body|<div|<canvas|<svg|<script|<style|<input/i.test(body);
  let name = named ? named[1].trim() : '';
  if (!name) name = isHtml ? 'app.html' : /\bfunction\b|=>|const |let / .test(body) ? 'app.js' : 'app.html';
  if (!/\.[A-Za-z0-9]{2,5}$/.test(name)) name += isHtml ? '.html' : '.txt';
  return { path: name.replace(/^\/+/, ''), content: body };
}

async function writeFileDirect(askText, onStep, mt, compact) {
  if (onStep) onStep({ label: 'writing the file' });
  const wrap = await callModel([
    { role: 'system', content: 'You write one complete, working file. Reply with the first line exactly ' +
      '"FILENAME: name.ext", then the entire file inside a single fenced code block. No commentary, ' +
      'no placeholders, no partial files, and the file must be finished — closing tags included. ' +
      'It must work with no internet: no CDN, no Google Fonts, no external images, no http(s) links; ' +
      'use system fonts and inline CSS. If the thing needs behaviour (a countdown, a sum, a click), ' +
      'put real working JavaScript in a <script> block. ' +
      (compact ? 'Keep it compact: under 90 lines, only what makes it work.' : '') },
    { role: 'user', content: String(askText || '').slice(0, 1200) },
  ], { tools: false, model: 'google/gemini-2.5-flash-lite', mt: mt || 1600 });
  if (!wrap || wrap.error) return { error: (wrap && wrap.error) || 'no reply' };
  const said = String((wrap.message && wrap.message.content) || '');
  const parsed = parseWrittenFile(said);
  if (!parsed) return { error: 'unparseable: ' + said.slice(0, 120) };
  parsed.content = offlineSafe(parsed.content);
  if (looksCutOff(parsed.content)) return { error: 'cut off at ' + parsed.content.length + ' bytes' };
  return { file: parsed };
}

async function runAgent(askText, history, live, onStep) {
  const files = new Map();
  const steps = [];
  const messages = [{ role: 'system', content: SYSTEM }];
  if (live && live.length) {
    messages.push({ role: 'system', content: 'LIVE DATA the app fetched for you:\n' + live.join('\n') });
  }
  messages.push(...history);

  const exec = async (name, args) => {
    if (name === 'run_js') return runJs(args.code || '');
    if (name === 'write_file') {
      const p = String(args.path || 'file.txt').replace(/^\/+/, '').slice(0, 120);
      const c = offlineSafe(String(args.content == null ? '' : args.content));
      if (c.length > 300000) return { ok: false, error: 'file too large (300 KB max)' };
      files.set(p, c);
      return { ok: true, path: p, bytes: c.length, files: [...files.keys()] };
    }
    if (name === 'read_file') {
      const p = String(args.path || '');
      return files.has(p) ? { ok: true, path: p, content: files.get(p) } : { ok: false, error: 'no such file: ' + p };
    }
    if (name === 'list_files') return { ok: true, files: [...files.entries()].map(([p, c]) => p + ' (' + c.length + ' bytes)') };
    if (name === 'fetch_url') return fetchUrl(String(args.url || ''));
    if (name === 'search_web') return searchWeb(String(args.query || ''));
    return { ok: false, error: 'unknown tool ' + name };
  };

  let answer = '';
  let usedModel = MODEL;
  const seenCalls = new Set();
  for (let stepNo = 0; stepNo < MAX_STEPS; stepNo++) {
    const res = await callModel(messages);
    if (res.error) {
      steps.push({ label: 'brain busy', detail: res.error });
      if (onStep) onStep({ label: 'brain was busy' });
      break;
    }
    usedModel = res.model || usedModel;
    const m = res.message;
    let calls = m.tool_calls || [];
    if (!calls.length && leaked(m.content)) {
      const salvaged = parseLeakedCall(m.content);
      if (salvaged) {
        calls = [{ id: 'printed_' + stepNo + '_' + Date.now(), type: 'function',
                   function: { name: salvaged.name, arguments: JSON.stringify(salvaged.args) } }];
        steps.push({ label: 'reading a printed tool call' });
        if (onStep) onStep({ label: 'recovering' });
      } else {
        steps.push({ label: 'the model printed tool syntax' });
        messages.push({ role: 'system', content:
          'Do not write tool_code, default_api or print(default_api...). Either call a tool with a ' +
          'real tool call, or answer in plain words for a person reading on a phone.' });
        continue;
      }
    }
    if (!calls.length) {
      answer = String(m.content || '').trim();
      if (answer) break;
    }
    if (calls.length) {
      messages.push({ role: 'assistant', content: m.content || '', tool_calls: calls });
      for (const c of calls) {
        let args = {};
        try { args = JSON.parse((c.function && c.function.arguments) || '{}'); } catch {}
        const name = (c.function && c.function.name) || '';
        const label = name === 'run_js' ? 'computing'
          : name === 'write_file' ? 'writing ' + (args.path || 'a file')
          : name === 'search_web' ? 'searching: ' + String(args.query || '').slice(0, 40)
          : name === 'fetch_url' ? 'reading ' + String(args.url || '').slice(0, 40)
          : name;
        if (onStep) onStep({ label });
        steps.push({ label });
        const out = await exec(name, args);
        messages.push({ role: 'tool', tool_call_id: c.id, content: fmt(out).slice(0, 3000) });
      }
      // A tool called twice with the same arguments will not change anything: stop looping.
      const sig = calls.map(c => (c.function && c.function.name) + '|' + (c.function && c.function.arguments)).join(';');
      if (seenCalls.has(sig)) break;
      seenCalls.add(sig);
      continue;
    }
    break;
  }

  // The final answer is written without tools, so it gets a real token budget.
  if (answer && leaked(answer)) answer = '';
  if (!answer) {
    const done = messages.filter(m => m.role === 'tool').map(m => String(m.content).slice(0, 900)).join('\n---\n');
    if (done) {
      if (onStep) onStep({ label: 'writing the answer' });
      const wrap = await callModel([
        ...messages.filter(m => m.role === 'user' || (m.role === 'system')),
        { role: 'system', content: 'Tool results so far (use only these facts):\n' + done.slice(0, 4000) },
        { role: 'user', content: 'Now answer my request in plain words. If you wrote files, name them and say how to open them.' },
      ], { tools: false });
      if (wrap.message) {
        const said = String(wrap.message.content || '').trim();
        answer = leaked(said) ? '' : said;
      }
      if (wrap.model) usedModel = wrap.model;
    }
  }
  if (!answer) {
    answer = files.size
      ? 'Done — ' + [...files.keys()].join(', ') + '. Tap a file below to save or open it.'
      : 'I could not finish that one. ' + (steps.length ? 'I tried: ' + steps.map(s => s.label).join(', ') + '.' : '');
  }
  // No file and nothing useful said: write it with one plain completion, then hand it to the phone.
  if (!files.size && BUILDY.test(String(askText || ''))) {
    let why = '';
    const tries = [{ mt: 3000 }, { mt: 2000, compact: true }, { mt: 1200, compact: true }];
    for (const t of tries) {
      try {
        const got = await writeFileDirect(askText, onStep, t.mt, t.compact);
        if (got.file) {
          files.set(got.file.path, got.file.content);
          steps.push({ label: 'wrote ' + got.file.path });
          answer = 'Wrote ' + got.file.path + ' — it is on this page now. Tap run on the file card.';
          why = '';
          break;
        }
        why = got.error || '';
      } catch (e) { why = String(e.message || e).slice(0, 120); }
      if (why) steps.push({ label: 'writer: ' + String(why).slice(0, 90) });
    }
    if (why && !files.size) answer = answer || ('I could not write that file. ' + why.slice(0, 120));
  }

  if (leaked(answer)) {
    const kept = answer.split('\n').filter(l => !LEAK.test(l)).join('\n').trim();
    answer = kept.length > 12 ? kept : '';
  }
  if (!answer) {
    answer = files.size
      ? 'Done — ' + [...files.keys()].join(', ') + '. Tap a file below to save or open it.'
      : 'I fumbled that one — my tools printed code instead of answering. Ask me again in one line.';
  }
  return { answer, files: [...files.entries()].map(([path, content]) => ({ path, content })), steps, model: usedModel };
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
  if (limited(ip)) return res.status(429).json({ error: 'Too many agent runs this hour. Rest a little.' });
  if (!Object.values(PROVIDERS).some(p => p.key())) {
    return res.status(500).json({ error: 'No model key configured on the server.' });
  }

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); }
  catch { return res.status(400).json({ error: 'bad json' }); }

  const messages = (body.messages || []).filter(m => m && (m.role === 'user' || m.role === 'assistant'))
    .slice(-16);
  if (!messages.length) return res.status(400).json({ error: 'Nothing to do.' });

  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  const askText = lastUser ? String(lastUser.content || '') : '';
  const live = askText ? await gatherLiveData(askText) : [];
  const stream = body.stream !== false;

  if (!stream) {
    const out = await runAgent(askText, messages, live, null);
    res.setHeader('X-Beast-Provider', 'OpenRouter');
    res.setHeader('X-Beast-Model', (out.model || MODEL) + ' (agent)');
    return res.json({
      choices: [{ message: { role: 'assistant', content: out.answer }, finish_reason: 'stop' }],
      model: MODEL + ' (agent)',
      steps: out.steps,
      files: out.files,
    });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('X-Beast-Provider', 'OpenRouter');
  res.setHeader('X-Beast-Model', MODEL + ' (agent)');
  res.status(200);
  const send = obj => { try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch {} };

  send({ beast_step: { label: 'planning' } });
  const out = await runAgent(askText, messages, live, s => send({ beast_step: s }));
  if (out.files.length) send({ beast_files: out.files.map(f => ({ path: f.path, bytes: f.content.length })) });

  // stream the answer in slices so it types out instead of appearing all at once
  for (let i = 0; i < out.answer.length; i += 48) {
    send({ choices: [{ delta: { content: out.answer.slice(i, i + 48) } }] });
  }
  send({ beast_files_full: out.files });
  res.write('data: [DONE]\n\n');
  res.end();
};

module.exports.runAgent = runAgent;
