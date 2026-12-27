#!/usr/bin/env node
/**
 * Beast AI — run it on your own machine.
 *
 *   node server.js            # then open http://localhost:3000
 *   PORT=8080 node server.js
 *
 * It serves the same `live/` files Vercel serves, and mounts the same three serverless
 * functions (`api/chat.js`, `api/remember.js`, `api/sync.js`), so localhost behaves exactly
 * like the deployed site — just without the internet in the middle. Keys are read from the
 * environment or from a `.env` file next to this script; they are never sent to the browser.
 *
 * Binds 0.0.0.0, so your phone on the same Wi-Fi can open http://<your-pc-ip>:3000 and use
 * the real thing against your own machine.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'live');
const PORT = Number(process.env.PORT || 3000);

/* ── .env, without any dependency ──────────────────────────────────────── */
(function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    let v = m[2].trim().replace(/^["']|["']$/g, '');
    if (!process.env[m[1]]) process.env[m[1]] = v;
  }
})();

/* ── the serverless functions, mounted as-is ───────────────────────────── */
const APIS = {
  '/api/chat': require('./api/chat.js'),
  '/api/agent': require('./api/agent.js'),
  '/api/remember': require('./api/remember.js'),
  '/api/sync': require('./api/sync.js'),
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.ico': 'image/x-icon',
};

function decor(res) {
  res.status = code => { res.statusCode = code; return res; };
  res.json = obj => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
    return res;
  };
  res.send = body => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
    return res;
  };
  return res;
}

function readBody(req, limit = 6 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      const ct = String(req.headers['content-type'] || '');
      if (ct.includes('application/json')) {
        try { return resolve(JSON.parse(raw)); } catch { return resolve({}); }
      }
      resolve(raw);
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const route = url.pathname.replace(/\/+$/, '') || '/';

  // ── the API ──
  const handler = APIS[route];
  if (handler) {
    try {
      if (req.method === 'POST' || req.method === 'PUT') req.body = await readBody(req);
      await handler(req, decor(res));
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: String(e.message || e) });
      else res.end();
    }
    return;
  }
  if (route.startsWith('/api/')) {
    return decor(res).status(404).json({ error: 'No such endpoint: ' + route });
  }

  // ── the app ──
  let file = path.join(PUBLIC, route === '/' ? 'index.html' : decodeURIComponent(route).replace(/^\/+/, ''));
  if (!file.startsWith(PUBLIC)) return decor(res).status(403).send('Nope.');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
  fs.readFile(file, (err, data) => {
    if (err) return decor(res).status(404).send('Not found');
    res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
    res.setHeader('Cache-Control', file.endsWith('index.html') ? 'no-store' : 'public, max-age=3600');
    res.end(data);
  });
});

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  const have = k => (process.env[k] ? 'set' : 'MISSING');
  console.log('\n  Beast AI — local server');
  console.log('  ─────────────────────────────────────────────');
  console.log('  this PC     : http://localhost:' + PORT);
  for (const ip of lanAddresses()) console.log('  same Wi-Fi  : http://' + ip + ':' + PORT + '   (open this on your phone)');
  console.log('  ─────────────────────────────────────────────');
  console.log('  OPENROUTER_API_KEY : ' + have('OPENROUTER_API_KEY'));
  console.log('  GOOGLE_API_KEY     : ' + have('GOOGLE_API_KEY'));
  console.log('  GROK_API_KEY       : ' + have('GROK_API_KEY'));
  console.log('  TURSO_AUTH_TOKEN   : ' + have('TURSO_AUTH_TOKEN'));
  console.log('\n  Ctrl+C to stop.\n');
});
