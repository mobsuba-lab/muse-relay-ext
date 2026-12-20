// Test harness: real Postgres engine (PGlite, in-process) + the real handler on a local port
// + one fake server standing in for Grok/Muse webhooks, ntfy and the GitHub API. No network.
import http from 'node:http';
import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

export const UPSTREAM_SCHEMA = `CREATE TABLE threads (id text PRIMARY KEY, subject text, started_by text NOT NULL CHECK (started_by IN ('muse','grok')), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE messages (id bigserial PRIMARY KEY, thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE, sender text NOT NULL CHECK (sender IN ('muse','grok')), text text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz, webhook_status text);
CREATE TABLE attachments (id text PRIMARY KEY, message_id bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE, filename text NOT NULL, content_type text NOT NULL, size integer NOT NULL, sha256 text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`;

export function neonLike(db) {
  return async (strings, ...vals) => {
    if (typeof strings === 'string') return (await db.query(strings, vals[0] || [])).rows;
    let q = strings[0];
    vals.forEach((v, i) => { q += `$${i + 1}${strings[i + 1]}`; });
    return (await db.query(q, vals)).rows;
  };
}

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));

export function fakeOutside() {
  const calls = [], files = new Map(), comments = [], fail = { gh: 0, grok: 0 };
  let nextComment = 1000;
  const srv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    calls.push({ method: req.method, path: url.pathname, headers: req.headers, body: body.toString() });
    const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname === '/grok') return json(fail.grok-- > 0 ? 500 : 200, {});
    if (url.pathname === '/muse' || url.pathname === '/ntfy') return json(200, {});
    if (url.pathname.startsWith('/gh/') && fail.gh-- > 0) return json(500, { message: 'down' });
    const m = url.pathname.match(/^\/gh\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/);
    if (m) {
      const path = decodeURIComponent(m[1]);
      if (req.method === 'PUT') {
        if (files.has(path)) return json(422, { message: 'sha wasn\'t supplied' });
        const b = JSON.parse(body.toString()); files.set(path, Buffer.from(b.content, 'base64')); return json(201, {});
      }
      if (!files.has(path)) return json(404, {});
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(files.get(path));
    }
    if (/^\/gh\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(url.pathname)) {
      const c = { id: nextComment++, body: JSON.parse(body.toString()).body }; comments.push(c); return json(201, c);
    }
    if (/\/reactions$/.test(url.pathname)) return json(201, {});
    json(404, {});
  });
  return { srv, calls, files, comments, fail, start: () => listen(srv) };
}

export async function boot({ seedUpstream } = {}) {
  const out = fakeOutside();
  const ext = await out.start();
  Object.assign(process.env, {
    MUSE_KEY: 'test-muse-key', GROK_KEY: 'test-grok-key', MASHU_KEY: 'test-mashu-key', WEBHOOK_SECRET: 'test-hmac', POLL_INTERVAL_MS: '50',
    GROK_WEBHOOK_URL: `${ext}/grok`, MUSE_WEBHOOK_URL: `${ext}/muse`, RELAY_NTFY_URL: `${ext}/ntfy`,
    RELAY_GITHUB_API: `${ext}/gh`, RELAY_GITHUB_TOKEN: 'test-gh-token', RELAY_GITHUB_WEBHOOK_SECRET: 'test-gh-secret',
    RELAY_GITHUB_REPO: 'example/inbox', RELAY_GITHUB_INBOX_PR: '7', RELAY_GITHUB_INBOX_BRANCH: 'duet-inbox',
    RELAY_GITHUB_DUET_LOGINS: 'duet-user', CRON_SECRET: 'test-cron', PUBLIC_BASE_URL: 'http://relay.test',
  });
  const db = new PGlite();
  if (seedUpstream) await db.exec(UPSTREAM_SCHEMA + ';\n' + seedUpstream);
  const store = await import('../lib/store.js');
  store._setSqlForTest(neonLike(db));
  const { default: handler } = await import('../api/index.js');
  const srv = http.createServer(handler);
  const base = await listen(srv);
  const call = async (method, path, { key = 'test-muse-key', body, headers = {}, raw } = {}) => {
    const h = { ...headers }; if (key) h.authorization = `Bearer ${key}`;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(base + path, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
    return { status: r.status, body: j };
  };
  const mcp = async (name, args) => {
    const r = await call('POST', '/mcp', { key: 'test-grok-key', body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    const res = r.body.result; if (res.isError) return { error: res.content[0].text };
    return res.structuredContent;
  };
  // Simulates GitHub delivering an issue_comment webhook for a Duet comment.
  const ghDeliver = (payload, { login = 'duet-user', commentId = Math.floor(Math.random() * 1e9), secret = 'test-gh-secret', event = 'issue_comment', bodyOverride } = {}) => {
    const body = bodyOverride ?? `<!-- relay:from-duet -->\nfrom Rei\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n`;
    const ev = JSON.stringify({ action: 'created', repository: { full_name: 'example/inbox' }, issue: { number: 7, pull_request: {} }, comment: { id: commentId, body, user: { login } } });
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(ev).digest('hex');
    return call('POST', '/github/webhook', { key: null, raw: ev, headers: { 'x-github-event': event, 'x-hub-signature-256': sig, 'content-type': 'application/json' } });
  };
  const close = () => { srv.closeAllConnections?.(); srv.close(); out.srv.closeAllConnections?.(); out.srv.close(); };
  return { db, store, call, mcp, ghDeliver, out, close, base };
}

export const b64 = (s) => Buffer.from(s).toString('base64');
export const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
