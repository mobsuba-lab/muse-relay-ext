// relay-ext 0.3.0: mashu joins with its own key. Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, b64, sha } from './harness.js';

let t;
before(async () => { t = await boot(); });
after(() => t.close());
const M = { key: 'test-mashu-key' };

test('mashu -> muse: to omitted or "muse" goes to muse, with a JSON file; muse reads it', async () => {
  const body = JSON.stringify({ report: 'synthetic' });
  const r = await t.call('POST', '/api/v1/messages', { ...M, body: { text: 'ましゅから', subject: 'テスト', attachments: [{ filename: 'r.json', content_type: 'application/json', content_base64: b64(body) }] } });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.message.sender, r.body.message.recipient], ['mashu', 'muse']);
  assert.equal(r.body.hooks.webhook, 'http_200');            // Muse is woken as for any message to Muse
  const r2 = await t.call('POST', '/api/v1/messages', { ...M, body: { to: 'muse', text: '2通目', thread_id: r.body.message.thread_id } });
  assert.equal(r2.status, 201);
  const inbox = await t.call('GET', '/api/v1/messages');     // Muse key
  const got = inbox.body.messages.filter((m) => m.sender === 'mashu');
  assert.equal(got.length, 2);
  const f = got[0].attachments[0];
  assert.equal(f.sha256, sha(Buffer.from(body)));
});

test('mashu cannot pick another recipient or relay_to (reason codes, 400)', async () => {
  for (const to of ['grok', 'duet', 'mashu', 'other']) {
    const r = await t.call('POST', '/api/v1/messages', { ...M, body: { to, text: 'x' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'MASHU_TO_MUSE_ONLY');
  }
  const r = await t.call('POST', '/api/v1/messages', { ...M, body: { text: 'x', relay_to: 'mashu' } });
  assert.deepEqual([r.status, r.body.code], [400, 'MASHU_RELAY_TO_NOT_ALLOWED']);
  const a = await t.call('POST', '/api/v1/ask', { ...M, body: { text: 'x' } });
  assert.deepEqual([a.status, a.body.code], [403, 'MASHU_NOT_ALLOWED']);
});

test('muse -> mashu works; grok and duet cannot send to mashu', async () => {
  const r = await t.call('POST', '/api/v1/messages', { body: { to: 'mashu', text: 'スバルから' } });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.message.sender, r.body.message.recipient], ['muse', 'mashu']);
  assert.equal(r.body.hooks.webhook, 'skipped:mashu_polls');
  assert.equal(r.body.hooks.ntfy, 'http_200');
  const g = await t.mcp('send_to_muse', { to: 'mashu', text: 'x' });
  assert.ok(g.error);
  const d = await t.ghDeliver({ to: 'mashu', text: 'x' });
  assert.equal(d.status, 422);   // the GitHub bridge answers rule errors with 422 (0.2.0 behaviour)
  assert.equal(d.body.code, 'TO_MASHU_MUSE_ONLY');
});

test('mashu reads only what is addressed to mashu; threads and files are its own only', async () => {
  const other = await t.call('POST', '/api/v1/messages', { body: { text: 'muse->grok, not for mashu', attachments: [{ filename: 'g.txt', content_base64: b64('g') }] } });
  const g2m = await t.mcp('send_to_muse', { text: 'grok->muse, not for mashu' });
  const mine = await t.call('POST', '/api/v1/messages', { body: { to: 'mashu', text: 'for mashu', attachments: [{ filename: 'm.txt', content_base64: b64('m') }] } });
  const list = await t.call('GET', '/api/v1/messages?unread_only=false', M);
  assert.equal(list.status, 200);
  assert.ok(list.body.messages.length >= 2);
  assert.ok(list.body.messages.every((m) => m.recipient === 'mashu'));
  const sig = await t.call('GET', '/api/v1/signal', M);
  assert.equal(sig.body.unread, list.body.messages.filter((m) => !m.read).length);
  const th = await t.call('GET', '/api/v1/threads?limit=100', M);
  const ids = th.body.threads.map((x) => x.id);
  assert.ok(!ids.includes(other.body.message.thread_id));
  assert.ok(!ids.includes(g2m.message.thread_id));
  assert.ok(ids.includes(mine.body.message.thread_id));
  assert.equal((await t.call('GET', `/api/v1/threads/${other.body.message.thread_id}`, M)).status, 404);
  const mt = await t.call('GET', `/api/v1/threads/${mine.body.message.thread_id}`, M);
  assert.ok(mt.body.messages.every((m) => m.sender === 'mashu' || m.recipient === 'mashu'));
  const fOther = other.body.message.attachments[0].id, fMine = mine.body.message.attachments[0].id;
  const raw = async (id, key) => (await fetch(`${t.base}/api/v1/files/${id}`, { headers: { authorization: `Bearer ${key}` } })).status;
  assert.equal(await raw(fMine, 'test-mashu-key'), 200);
  assert.equal(await raw(fOther, 'test-mashu-key'), 404);
  assert.equal(await raw(fOther, 'test-muse-key'), 200);    // Muse and Grok keys unchanged
});

test('mashu acks only its own messages; muse view unchanged', async () => {
  const toMuse = await t.mcp('send_to_muse', { text: 'grok->muse ack test' });
  const r = await t.call('POST', '/api/v1/messages/read', { ...M, body: { message_ids: [toMuse.message.id] } });
  assert.equal(r.body.marked_read, 0);
  const p = await t.call('POST', '/api/v1/messages/processed', { ...M, body: { message_ids: [toMuse.message.id] } });
  assert.equal(p.body.marked_processed, 0);
  const mine = await t.call('POST', '/api/v1/messages', { body: { to: 'mashu', text: 'ack me' } });
  const ok = await t.call('POST', '/api/v1/messages/processed', { ...M, body: { message_ids: [mine.body.message.id] } });
  assert.equal(ok.body.marked_processed, 1);
  const museThreads = await t.call('GET', '/api/v1/threads?limit=100');
  assert.ok(museThreads.body.threads.some((x) => x.id === mine.body.message.thread_id));   // Muse still sees every thread
});

test('no MASHU_KEY set = mashu cannot connect; wrong key is 401', async () => {
  assert.equal((await t.call('GET', '/api/v1/signal', { key: 'wrong' })).status, 401);
  const k = process.env.MASHU_KEY; delete process.env.MASHU_KEY;
  try { assert.equal((await t.call('GET', '/api/v1/signal', M)).status, 401); }
  finally { process.env.MASHU_KEY = k; }
});
