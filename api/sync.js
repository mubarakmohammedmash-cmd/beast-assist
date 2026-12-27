/* Beast AI — cloud vault on Turso (libsql over HTTP).
 *
 * The phone holds a random passphrase. It never leaves the phone; the phone sends
 * only sha256(passphrase) as the row key, so the database cannot be read without it
 * and two devices typing the same passphrase share one vault.
 *
 * Env (never in the repo): TURSO_DATABASE_URL, TURSO_AUTH_TOKEN
 */

const HOST = (process.env.TURSO_DATABASE_URL || 'libsql://beast-ai-mmohammed.aws-us-west-2.turso.io')
  .replace(/^libsql:\/\//, 'https://')
  .replace(/\/+$/, '');
const TOKEN = process.env.TURSO_AUTH_TOKEN || '';

function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;                       // native fetch from the app sends no Origin
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  try { return new URL(o).host === host; } catch { return false; }
}

async function sql(statements) {
  const body = {
    requests: statements.map(s => ({
      type: 'execute',
      stmt: {
        sql: s.sql,
        args: (s.args || []).map(a => ({ type: 'text', value: a == null ? '' : String(a) })),
      },
    })).concat([{ type: 'close' }]),
  };
  const r = await fetch(HOST + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error('turso ' + r.status + ': ' + text.slice(0, 240));
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('turso returned non-JSON'); }
  return j.results || [];
}

function rowsOf(result) {
  const res = result && result.response && result.response.result;
  if (!res || !res.rows) return [];
  const cols = (res.cols || []).map(c => c.name);
  return res.rows.map(row => {
    const o = {};
    row.forEach((cell, i) => { o[cols[i]] = cell && cell.value != null ? cell.value : null; });
    return o;
  });
}

const SCHEMA =
  'CREATE TABLE IF NOT EXISTS vault (' +
  'k TEXT PRIMARY KEY, memory TEXT, chat TEXT, state TEXT, apps TEXT, updated INTEGER)';

// each pipeline result looks like {"type":"ok","response":{...}} or {"type":"error",...}
function failed(result) {
  if (!result) return 'empty result';
  if (result.type === 'error') return (result.error && (result.error.message || result.error.code)) || 'sql error';
  if (result.type !== 'ok') return 'unexpected reply: ' + result.type;
  return '';
}

module.exports = async function handler(req, res) {
  const json = (code, obj) => { res.status(code).json(obj); };

  if (!sameOrigin(req)) return json(403, { error: 'cross-origin blocked' });
  if (!TOKEN) {
    return json(501, {
      error: 'cloud vault not configured yet',
      hint: 'Add TURSO_AUTH_TOKEN to the Vercel project env vars (database: beast-ai-mmohammed).',
      host: HOST,
      schema: SCHEMA,
    });
  }
  if (req.method === 'GET') {
    try {
      const out = await sql([{ sql: 'SELECT count(*) AS n FROM vault' }]);
      const row = rowsOf(out[0])[0] || {};
      return json(200, { cloud: true, host: HOST, vaults: Number(row.n || 0) });
    } catch (e) {
      return json(502, { cloud: false, host: HOST, error: String(e.message || e).slice(0, 300) });
    }
  }
  if (req.method !== 'POST') return json(405, { error: 'POST only' });

  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); }
  catch { return json(400, { error: 'bad json' }); }

  const key = String(req.headers['x-beast-vault'] || body.key || '').toLowerCase();
  if (!/^[a-f0-9]{32,64}$/.test(key)) {
    return json(400, { error: 'missing or malformed vault key' });
  }
  const op = body.op === 'push' ? 'push' : 'pull';

  try {
    const made = await sql([{ sql: SCHEMA }]);
    const schemaBad = failed(made[0]);
    if (schemaBad) return json(502, { error: 'could not prepare table: ' + schemaBad });

    if (op === 'pull') {
      const out = await sql([{
        sql: 'SELECT memory, chat, state, apps, updated FROM vault WHERE k = ?1',
        args: [key],
      }]);
      const pullBad = failed(out[0]);
      if (pullBad) return json(502, { error: 'read rejected: ' + pullBad });
      const row = rowsOf(out[0])[0];
      const parse = t => { try { return JSON.parse(t || 'null'); } catch { return null; } };
      return json(200, {
        cloud: true,
        found: !!row,
        updated: row ? Number(row.updated || 0) : 0,
        memory: row ? parse(row.memory) : null,
        chat: row ? parse(row.chat) : null,
        state: row ? parse(row.state) : null,
        apps: row ? parse(row.apps) : null,
      });
    }

    const d = body.data || {};
    const cap = (x, n) => JSON.stringify(x || null).length > n ? null : JSON.stringify(x || null);
    const memory = cap(d.memory, 40000);
    const chat = cap(d.chat, 900000);          // images are stripped on the phone
    const state = cap(d.state, 60000);
    const apps = cap(d.apps, 8000);
    const updated = Date.now();

    const out = await sql([{
      sql: 'INSERT INTO vault (k, memory, chat, state, apps, updated) VALUES (?1,?2,?3,?4,?5,?6) ' +
           'ON CONFLICT(k) DO UPDATE SET memory=excluded.memory, chat=excluded.chat, ' +
           'state=excluded.state, apps=excluded.apps, updated=excluded.updated',
      args: [key, memory, chat, state, apps, String(updated)],
    }]);
    const bad = failed(out[0]);
    if (bad) return json(502, { error: 'write rejected: ' + bad, raw: JSON.stringify(out[0] || {}).slice(0, 300) });
    return json(200, { cloud: true, saved: updated, bytes: (memory || '').length + (chat || '').length });
  } catch (e) {
    const msg = String(e.message || e).slice(0, 300);
    const hint = /401|403|auth|Unauthorized|token/i.test(msg)
      ? 'Turso rejected the token. Create a token for this database (turso db tokens create beast-ai-mmohammed) and set TURSO_AUTH_TOKEN.'
      : /ENOTFOUND|fetch failed|network/i.test(msg)
        ? 'Could not reach ' + HOST + ' — check the database URL.'
        : '';
    return json(502, { error: msg, hint });
  }
};
