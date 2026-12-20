import crypto from 'node:crypto';
import { setWebhookStatus, setHookStatus } from './store.js';
import { pushToDuet } from './bridge.js';

// POST each new Muse message to GROK_WEBHOOK_URL, signed with HMAC-SHA256.
// Headers: X-Relay-Timestamp (unix seconds), X-Relay-Signature: sha256=<hex of HMAC(secret, `${timestamp}.${body}`)>,
// and X-Relay-Secret (the raw shared secret) for receivers that can only compare a static header.
// If GROK_WEBHOOK_AUTH is set, it is also sent verbatim as the Authorization header (e.g. "Bearer <token>").
export async function notifyGrok(message) {
  const url = process.env.GROK_WEBHOOK_URL;
  if (!url) return 'skipped:no_url';
  const secret = process.env.WEBHOOK_SECRET || '';
  const body = JSON.stringify({ event: 'muse.message.created', message });
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  const headers = {
    'content-type': 'application/json', 'user-agent': 'muse-relay/1.0',
    'x-relay-timestamp': ts, 'x-relay-signature': `sha256=${sig}`, 'x-relay-secret': secret,
    'x-relay-event': 'muse.message.created',
  };
  const auth = process.env.GROK_WEBHOOK_AUTH;
  if (auth) headers.authorization = auth;
  let status;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers,
      body, signal: AbortSignal.timeout(5000),
    });
    status = `http_${r.status}`;
  } catch (e) { status = `error:${e.name}`; }
  try { await setWebhookStatus(message.id, status); } catch {}
  return status;
}

// Optional: POST each new Grok->Muse message to MUSE_WEBHOOK_URL (e.g. a Zapier/n8n catch hook or any
// endpoint that can wake Muse). Same signing headers as notifyGrok; MUSE_WEBHOOK_AUTH is sent verbatim as Authorization.
export async function notifyMuse(message) {
  const url = process.env.MUSE_WEBHOOK_URL;
  if (!url) return 'skipped:no_url';
  const secret = process.env.WEBHOOK_SECRET || '';
  const body = JSON.stringify({ event: 'grok.message.created', message });
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  const headers = { 'content-type': 'application/json', 'user-agent': 'muse-relay/1.0',
    'x-relay-timestamp': ts, 'x-relay-signature': `sha256=${sig}`, 'x-relay-event': 'grok.message.created' };
  if (process.env.MUSE_WEBHOOK_AUTH) headers.authorization = process.env.MUSE_WEBHOOK_AUTH;
  try {
    const r = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) });
    return `http_${r.status}`;
  } catch (e) { return `error:${e.name}`; }
}

// ---- relay-ext 0.2.0: hooks run after every stored message ----
// Record a hook result. A failed write is logged with its stage, never dropped silently.
export async function record(id, field, status) {
  try { field === 'webhook' ? await setWebhookStatus(id, status) : await setHookStatus(id, field, status); }
  catch (e) { console.error(`[relay-ext] stage=record field=${field} message=${id} error=${e.message}`); return `${status};record_failed`; }
  return status;
}

// ntfy: body is only "新着あり". No sender, subject, text or ids, because a guessed topic can be read by anyone.
export async function notifyNtfy(message) {
  const url = process.env.RELAY_NTFY_URL;
  if (!url) return 'skipped:no_url';
  const only = (process.env.RELAY_NTFY_RECIPIENTS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (only.length && !only.includes(message.recipient)) return 'skipped:recipient';
  const headers = { 'content-type': 'text/plain; charset=utf-8', 'user-agent': 'muse-relay/1.1' };
  if (process.env.RELAY_NTFY_TOKEN) headers.authorization = `Bearer ${process.env.RELAY_NTFY_TOKEN}`;
  try {
    const r = await fetch(url, { method: 'POST', headers, body: '新着あり', signal: AbortSignal.timeout(5000) });
    return `http_${r.status}`;
  } catch (e) { return `error:${e.name}`; }
}

// One entry point for every new message: wake the recipient, then ntfy. Every status is stored and returned.
export async function afterSend(message) {
  const hooks = {};
  if (message.recipient === 'grok') hooks.webhook = await notifyGrok(message);
  else if (message.recipient === 'muse') hooks.webhook = await record(message.id, 'webhook', await notifyMuse(message));
  else if (message.recipient === 'duet') hooks.bridge = await pushToDuet(message);
  else if (message.recipient === 'mashu') hooks.webhook = 'skipped:mashu_polls';   // relay-ext 0.3.0: mashu reads by polling; ntfy below as usual
  hooks.ntfy = await record(message.id, 'ntfy', await notifyNtfy(message));
  return hooks;
}
