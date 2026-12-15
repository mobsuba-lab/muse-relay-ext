// relay-ext 0.2.0: GitHub bridge for Claude Duet.
// Out: a message to "duet" becomes a comment on the inbox PR (files go to the inbox branch first).
//      A new PR comment is what wakes a Duet thread that subscribed to the PR.
// In:  a Duet comment on the same PR that starts with MARK_IN comes back through the GitHub webhook.
import crypto from 'node:crypto';
import * as store from './store.js';
import { HttpError } from './store.js';
import { afterSend, record } from './webhook.js';

export const MARK_OUT = '<!-- relay:to-duet -->';
export const MARK_IN = '<!-- relay:from-duet -->';
export const MARK_RECEIPT = '<!-- relay:receipt -->';
export const IN_PATH_PREFIX = 'from-duet/';
const NEEDED = ['RELAY_GITHUB_TOKEN', 'RELAY_GITHUB_REPO', 'RELAY_GITHUB_INBOX_PR', 'RELAY_GITHUB_INBOX_BRANCH'];
const env = (k) => process.env[k] || '';
const api = () => (env('RELAY_GITHUB_API') || 'https://api.github.com').replace(/\/$/, '');
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

async function gh(method, path, body, accept = 'application/vnd.github+json') {
  const headers = { authorization: `Bearer ${env('RELAY_GITHUB_TOKEN')}`, accept, 'x-github-api-version': '2022-11-28', 'user-agent': 'muse-relay/1.1' };
  if (body) headers['content-type'] = 'application/json';
  let r;
  try { r = await fetch(api() + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) }); }
  catch (e) { throw new HttpError(502, `github ${method} ${path}: ${e.name}`, 'GITHUB_UNREACHABLE'); }
  if (!r.ok) { const e = new HttpError(502, `github ${method} ${path} -> ${r.status}`, `GITHUB_HTTP_${r.status}`); e.ghStatus = r.status; throw e; }
  return r;
}
// JSON that cannot close the code fence or forge an HTML-comment marker.
const safeJson = (o) => JSON.stringify(o, null, 2).replace(/`/g, '\\u0060').replace(/</g, '\\u003c');

export async function pushToDuet(message) {
  const missing = NEEDED.filter((k) => !env(k));
  if (missing.length) return record(message.id, 'bridge', `error:NOT_CONFIGURED(${missing.join(',')})`);
  const repo = env('RELAY_GITHUB_REPO'), branch = env('RELAY_GITHUB_INBOX_BRANCH');
  try {
    const files = [];
    for (const a of message.attachments || []) {
      if (a.expired) { files.push({ id: a.id, filename: a.filename, sha256: a.sha256, size: a.size, path: null, expired: true }); continue; }
      const path = `inbox/${message.id}/${a.id}-${a.filename}`;
      const { content_base64 } = await store.getAttachment(a.id);
      try { await gh('PUT', `/repos/${repo}/contents/${enc(path)}`, { message: `relay: inbox ${message.id} ${a.id}`, content: content_base64, branch }); }
      catch (e) { if (e.ghStatus !== 422) throw e; } // 422 = path already there from an earlier try; the id in the path is unique
      files.push({ id: a.id, filename: a.filename, sha256: a.sha256, size: a.size, path });
    }
    const payload = { relay: 'to-duet', id: message.id, thread_id: message.thread_id, sender: message.sender, relay_to: message.relay_to,
      created_at: message.created_at, text: message.text, attachments: files, branch };
    const body = `${MARK_OUT}\nRelay message ${message.id} from ${message.sender}\n\n\`\`\`json\n${safeJson(payload)}\n\`\`\`\n`;
    const r = await gh('POST', `/repos/${repo}/issues/${Number(env('RELAY_GITHUB_INBOX_PR'))}/comments`, { body });
    const c = await r.json();
    return record(message.id, 'bridge', `ok:comment_${c.id}`);
  } catch (e) {
    console.error(`[relay-ext] stage=bridge_out message=${message.id} code=${e.code || 'ERROR'} error=${e.message}`);
    return record(message.id, 'bridge', `error:${e.code || e.name}`);
  }
}

export function verifyGithubSignature(raw, header) {
  const secret = env('RELAY_GITHUB_WEBHOOK_SECRET');
  if (!secret) throw new HttpError(500, 'RELAY_GITHUB_WEBHOOK_SECRET is not set', 'NOT_CONFIGURED');
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const got = String(header || '');
  if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw new HttpError(401, 'bad X-Hub-Signature-256', 'SIGNATURE_INVALID');
}

const ignored = (code) => ({ status: 202, body: { ignored: code } });

// Returns { status, body }. Never throws for a payload problem: it answers with a reason code
// and, when the comment was meant for the relay, posts a receipt comment so Duet sees the refusal.
export async function ingestFromDuet(raw, headers) {
  verifyGithubSignature(raw, headers['x-hub-signature-256']);
  const event = headers['x-github-event'];
  if (event === 'ping') return { status: 200, body: { ok: true, event: 'ping' } };
  if (event !== 'issue_comment') return ignored('EVENT_IGNORED');
  let ev;
  try { ev = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, body: { error: 'body is not JSON', code: 'BODY_INVALID' } }; }
  if (ev.action !== 'created') return ignored('ACTION_IGNORED');
  if (ev.repository?.full_name !== env('RELAY_GITHUB_REPO')) return ignored('REPO_MISMATCH');
  if (!ev.issue?.pull_request || ev.issue.number !== Number(env('RELAY_GITHUB_INBOX_PR'))) return ignored('PR_MISMATCH');
  const text = String(ev.comment?.body || '');
  if (!text.startsWith(MARK_IN)) return ignored('NOT_FROM_DUET');
  const logins = env('RELAY_GITHUB_DUET_LOGINS').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!logins.includes(String(ev.comment.user?.login || '').toLowerCase())) return { status: 403, body: { error: 'comment author is not allowed', code: 'LOGIN_NOT_ALLOWED' } };

  const commentId = ev.comment.id;
  try {
    const m = text.match(/```json[ \t]*\r?\n([\s\S]*?)\r?\n```/);
    if (!m) throw new HttpError(422, 'no ```json block in the comment', 'PAYLOAD_MISSING');
    let p;
    try { p = JSON.parse(m[1]); } catch { throw new HttpError(422, 'the ```json block is not valid JSON', 'PAYLOAD_INVALID'); }
    const out = { comment_id: commentId };
    if (p.text != null || (p.attachments && p.attachments.length)) {
      const attachments = [];
      for (const [i, a] of (Array.isArray(p.attachments) ? p.attachments : []).entries()) {
        if (typeof a?.path !== 'string' || !a.path.startsWith(IN_PATH_PREFIX) || a.path.split('/').includes('..')) throw new HttpError(422, `attachments[${i}].path must be under ${IN_PATH_PREFIX}`, 'PATH_INVALID');
        if (typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256)) throw new HttpError(422, `attachments[${i}].sha256 is required (64 hex)`, 'SHA256_MISSING');
        const r = await gh('GET', `/repos/${env('RELAY_GITHUB_REPO')}/contents/${enc(a.path)}?ref=${encodeURIComponent(env('RELAY_GITHUB_INBOX_BRANCH'))}`, null, 'application/vnd.github.raw');
        const buf = Buffer.from(await r.arrayBuffer());
        if (crypto.createHash('sha256').update(buf).digest('hex') !== a.sha256) throw new HttpError(422, `attachments[${i}] sha256 does not match the file on the branch`, 'SHA256_MISMATCH');
        attachments.push({ filename: a.filename || a.path.split('/').pop(), content_type: a.content_type, content_base64: buf.toString('base64') });
      }
      const message = await store.sendMessage('duet', { to: p.to, thread_id: p.thread_id, subject: p.subject, text: p.text, relay_to: p.relay_to, attachments }, { source_ref: `gh-comment:${commentId}` });
      out.message = message;
      out.hooks = await afterSend(message);
    }
    if (Array.isArray(p.ack?.read) && p.ack.read.length) out.marked_read = (await store.markRead('duet', { message_ids: p.ack.read })).marked_read;
    if (Array.isArray(p.ack?.processed) && p.ack.processed.length) out.marked_processed = (await store.markProcessed('duet', { message_ids: p.ack.processed })).marked_processed;
    if (!out.message && out.marked_read == null && out.marked_processed == null) throw new HttpError(422, 'nothing to do: give text, attachments or ack', 'PAYLOAD_EMPTY');
    out.receipt = await react(commentId);
    return { status: 200, body: out };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.code === 'DUPLICATE') return { status: 200, body: { duplicate: true, code: 'DUPLICATE', comment_id: commentId } };
    console.error(`[relay-ext] stage=bridge_in comment=${commentId} code=${e.code} error=${e.message}`);
    const receipt = await postReceipt(`${MARK_RECEIPT}\nRelay refused comment ${commentId}: ${e.code}. ${e.message}`);
    return { status: e.status >= 500 ? 502 : 422, body: { error: e.message, code: e.code || 'ERROR', receipt } };
  }
}

async function react(commentId) {
  try { await gh('POST', `/repos/${env('RELAY_GITHUB_REPO')}/issues/comments/${commentId}/reactions`, { content: '+1' }); return 'ok:+1'; }
  catch (e) { console.error(`[relay-ext] stage=receipt comment=${commentId} error=${e.message}`); return `error:${e.code}`; }
}
async function postReceipt(body) {
  try { await gh('POST', `/repos/${env('RELAY_GITHUB_REPO')}/issues/${Number(env('RELAY_GITHUB_INBOX_PR'))}/comments`, { body }); return 'ok:comment'; }
  catch (e) { console.error(`[relay-ext] stage=receipt error=${e.message}`); return `error:${e.code}`; }
}

// Daily (Vercel Hobby cron): drop attachment bytes after the retention days, retry Duet deliveries (max 3 tries each).
export async function dailyCron() {
  const purge = await store.purgeOldAttachments();
  const retried = [];
  for (const m of await store.listUndeliveredDuet(3)) retried.push({ id: m.id, bridge: await pushToDuet(m) });
  return { purge, retried };
}
