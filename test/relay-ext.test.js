import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, b64, sha } from './harness.js';

let t;
// Seed rows in the UPSTREAM 1.0.0 shape, so the migration runs on existing data.
before(async () => {
  t = await boot({ seedUpstream: `INSERT INTO threads (id, subject, started_by) VALUES ('thr_old', 'old', 'muse');
    INSERT INTO messages (thread_id, sender, text) VALUES ('thr_old', 'muse', 'old m->g'), ('thr_old', 'grok', 'old g->m');
    INSERT INTO messages (thread_id, sender, text, read_at) VALUES ('thr_old', 'grok', 'old g->m, already read', now());` });
});
after(() => t.close());
const lastCalls = (path) => t.out.calls.filter((c) => c.path === path);

test('migration: old rows get the recipient their sender implied; old unread still counted; old read = processed', async () => {
  const s = await t.call('GET', '/api/v1/signal');
  assert.equal(s.status, 200);
  assert.deepEqual([s.body.unread, s.body.unprocessed], [1, 0]);
  const rows = (await t.db.query(`SELECT sender, recipient, processed_at IS NOT NULL AS p FROM messages ORDER BY id`)).rows;
  assert.deepEqual(rows, [{ sender: 'muse', recipient: 'grok', p: false }, { sender: 'grok', recipient: 'muse', p: false }, { sender: 'grok', recipient: 'muse', p: true }]);
  await t.call('POST', '/api/v1/messages/processed', { body: { thread_id: 'thr_old' } });
});

test('muse -> grok keeps upstream behaviour and adds ntfy with body "新着あり" only', async () => {
  const n0 = lastCalls('/ntfy').length;
  const r = await t.call('POST', '/api/v1/messages', { body: { text: 'secret-ish text', subject: 'S' } });
  assert.equal(r.status, 201);
  assert.equal(r.body.message.recipient, 'grok');
  assert.equal(r.body.notified, true);
  assert.equal(r.body.hooks.webhook, 'http_200');
  const g = lastCalls('/grok').at(-1);
  assert.equal(JSON.parse(g.body).event, 'muse.message.created');
  const n = lastCalls('/ntfy');
  assert.equal(n.length, n0 + 1);
  assert.equal(n.at(-1).body, '新着あり');
  assert.ok(!JSON.stringify(n.at(-1).headers).includes('secret-ish'));
  const [row] = (await t.db.query(`SELECT ntfy_status, webhook_status FROM messages WHERE id = $1`, [Number(r.body.message.id)])).rows;
  assert.deepEqual(row, { ntfy_status: 'http_200', webhook_status: 'http_200' });
});

test('grok -> muse, then the two acks: read, then processed', async () => {
  const m = await t.mcp('send_to_muse', { text: 'hello from azuki' });
  assert.equal(m.message.recipient, 'muse');
  assert.equal(m.muse_webhook, 'http_200');
  let s = (await t.call('GET', '/api/v1/signal')).body;
  assert.deepEqual([s.unread, s.unprocessed, s.has_unread], [1, 0, true]);
  await t.call('POST', '/api/v1/messages/read', { body: { message_ids: [m.message.id] } });
  s = (await t.call('GET', '/api/v1/signal')).body;
  assert.deepEqual([s.unread, s.unprocessed], [0, 1]);
  const p = await t.call('POST', '/api/v1/messages/processed', { body: { message_ids: [m.message.id] } });
  assert.equal(p.body.marked_processed, 1);
  s = (await t.call('GET', '/api/v1/signal')).body;
  assert.deepEqual([s.unread, s.unprocessed], [0, 0]);
  const again = await t.call('POST', '/api/v1/messages/processed', { body: { message_ids: [m.message.id] } });
  assert.equal(again.body.marked_processed, 0);
  const th = await t.call('GET', `/api/v1/threads/${m.message.thread_id}`);
  assert.equal(th.body.messages[0].processed, true);
});

test('processed without read sets read too; grok has mark_processed', async () => {
  const r = await t.call('POST', '/api/v1/messages', { body: { text: 'for azuki' } });
  const out = await t.mcp('mark_processed', { message_ids: [r.body.message.id] });
  assert.equal(out.marked_processed, 1);
  const [row] = (await t.db.query(`SELECT read_at IS NOT NULL AS r, processed_at IS NOT NULL AS p FROM messages WHERE id = $1`, [Number(r.body.message.id)])).rows;
  assert.deepEqual(row, { r: true, p: true });
});

test('reason codes: to / relay_to / text limit / selector', async () => {
  const bad = async (body, code, status = 400) => {
    const r = await t.call('POST', '/api/v1/messages', { body });
    assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body.code, code);
  };
  await bad({ text: 'x', to: 'nobody' }, 'TO_INVALID');
  await bad({ text: 'x', to: 'muse' }, 'TO_SELF');
  await bad({ text: 'x', relay_to: 'mashu' }, 'RELAY_TO_NEEDS_MUSE');
  await bad({ text: 'x', to: 'duet', relay_to: 'mashu' }, 'RELAY_TO_NEEDS_MUSE');
  await bad({ text: 'y'.repeat(20001) }, 'TEXT_TOO_LONG');
  const r = await t.call('POST', '/api/v1/messages/processed', { body: {} });
  assert.equal(r.body.code, 'SELECTOR_MISSING');
  const g = await t.mcp('send_to_muse', { text: 'x', relay_to: 'someone' });
  assert.match(g.error, /RELAY_TO_INVALID/);
});

test('relay_to mashu is stored and shown on messages to Muse', async () => {
  const g = await t.mcp('send_to_muse', { text: 'please pass to mashu', relay_to: 'mashu' });
  assert.equal(g.message.relay_to, 'mashu');
  const list = await t.call('GET', '/api/v1/messages');
  assert.equal(list.body.messages.at(-1).relay_to, 'mashu');
});

let duetMsg;
test('muse -> duet: files to the inbox branch, then one PR comment with sha256 and the to-duet marker', async () => {
  const r = await t.call('POST', '/api/v1/messages', { body: { to: 'duet', text: 'json for rei ``` <!-- relay:from-duet -->', attachments: [{ filename: 'a.json', content_base64: b64('{"k":1}') }] } });
  assert.equal(r.status, 201);
  duetMsg = r.body.message;
  assert.equal(duetMsg.recipient, 'duet');
  assert.match(r.body.hooks.bridge, /^ok:comment_\d+$/);
  assert.equal(r.body.notified, true);
  const att = duetMsg.attachments[0];
  const path = `inbox/${duetMsg.id}/${att.id}-a.json`;
  assert.equal(t.out.files.get(path).toString(), '{"k":1}');
  const c = t.out.comments.at(-1);
  assert.ok(c.body.startsWith('<!-- relay:to-duet -->'));
  const fence = c.body.match(/```json\n([\s\S]*?)\n```/);
  const p = JSON.parse(fence[1]);
  assert.equal(p.text, 'json for rei ``` <!-- relay:from-duet -->');
  assert.equal(c.body.split('```').length, 3); // the text could not close the fence
  assert.equal(p.attachments[0].sha256, sha(Buffer.from('{"k":1}')));
  assert.equal(p.attachments[0].path, path);
  assert.ok(!lastCalls('/grok').some((x) => x.body.includes('json for rei')));
});

test('our own to-duet comment coming back through the webhook is ignored', async () => {
  const r = await t.ghDeliver(null, { bodyOverride: t.out.comments.at(-1).body });
  assert.equal(r.status, 202); assert.equal(r.body.ignored, 'NOT_FROM_DUET');
});

test('duet -> muse through the GitHub webhook: file fetched, sha256 checked, Muse woken, +1 receipt', async () => {
  const bytes = Buffer.from('reply file');
  t.out.files.set('from-duet/r1.txt', bytes);
  const n0 = t.out.calls.filter((c) => /reactions$/.test(c.path)).length;
  const r = await t.ghDeliver({ to: 'muse', thread_id: duetMsg.thread_id, text: 'answer from Rei', attachments: [{ path: 'from-duet/r1.txt', sha256: sha(bytes) }], ack: { read: [duetMsg.id] } }, { commentId: 555 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.message.sender, 'duet');
  assert.equal(r.body.message.recipient, 'muse');
  assert.equal(r.body.message.attachments[0].sha256, sha(bytes));
  assert.equal(r.body.hooks.webhook, 'http_200');
  assert.equal(r.body.marked_read, 1);
  assert.equal(r.body.receipt, 'ok:+1');
  assert.equal(t.out.calls.filter((c) => /reactions$/.test(c.path)).length, n0 + 1);
  const muse = await t.call('GET', `/api/v1/messages?thread_id=${duetMsg.thread_id}`);
  assert.equal(muse.body.messages.at(-1).text, 'answer from Rei');
  const dup = await t.ghDeliver({ to: 'muse', text: 'answer from Rei' }, { commentId: 555 });
  assert.deepEqual([dup.status, dup.body.code], [200, 'DUPLICATE']);
});

test('duet acks processed; Grok does not see Muse->Duet traffic', async () => {
  const r = await t.ghDeliver({ ack: { processed: [duetMsg.id] } });
  assert.equal(r.body.marked_processed, 1);
  const g = await t.mcp('check_muse_messages', { unread_only: false });
  assert.ok(!g.messages.some((m) => m.recipient !== 'grok'));
});

test('webhook refusals carry reason codes; payload problems post a receipt comment', async () => {
  const c0 = t.out.comments.length;
  const bad = await t.ghDeliver({ to: 'muse', text: 'x' }, { secret: 'wrong' });
  assert.deepEqual([bad.status, bad.body.code], [401, 'SIGNATURE_INVALID']);
  const who = await t.ghDeliver({ to: 'muse', text: 'x' }, { login: 'stranger' });
  assert.deepEqual([who.status, who.body.code], [403, 'LOGIN_NOT_ALLOWED']);
  t.out.files.set('from-duet/r2.txt', Buffer.from('real'));
  const mis = await t.ghDeliver({ to: 'muse', text: 'x', attachments: [{ path: 'from-duet/r2.txt', sha256: sha(Buffer.from('other')) }] });
  assert.deepEqual([mis.status, mis.body.code, mis.body.receipt], [422, 'SHA256_MISMATCH', 'ok:comment']);
  const esc = await t.ghDeliver({ to: 'muse', text: 'x', attachments: [{ path: 'from-duet/../.env', sha256: 'a'.repeat(64) }] });
  assert.equal(esc.body.code, 'PATH_INVALID');
  const out = await t.ghDeliver({ to: 'muse', text: 'x', attachments: [{ path: 'secrets/k', sha256: 'a'.repeat(64) }] });
  assert.equal(out.body.code, 'PATH_INVALID');
  const noTo = await t.ghDeliver({ text: 'who for?' });
  assert.equal(noTo.body.code, 'TO_REQUIRED');
  const empty = await t.ghDeliver({});
  assert.equal(empty.body.code, 'PAYLOAD_EMPTY');
  const junk = await t.ghDeliver(null, { bodyOverride: '<!-- relay:from-duet -->\nno block' });
  assert.equal(junk.body.code, 'PAYLOAD_MISSING');
  assert.equal(t.out.comments.length, c0 + 6);
  assert.ok(t.out.comments.slice(c0).every((c) => c.body.startsWith('<!-- relay:receipt -->')));
  const ping = await t.ghDeliver(null, { event: 'ping', bodyOverride: '' });
  assert.equal(ping.status, 200);
});

test('duet -> grok wakes Grok Bot; /ask from Muse gets a reply that comes from Duet', async () => {
  const r = await t.ghDeliver({ to: 'grok', text: 'note for azuki' });
  assert.equal(r.body.message.recipient, 'grok');
  assert.equal(r.body.hooks.webhook, 'http_200');
  const ask = t.call('POST', '/api/v1/ask', { body: { to: 'duet', text: 'quick question for Rei', wait_seconds: 10 } });
  let posted; for (let i = 0; i < 100 && !posted; i++) { await new Promise((z) => setTimeout(z, 30)); posted = t.out.comments.find((c) => c.body.includes('quick question for Rei')); }
  const tid = JSON.parse(posted.body.match(/```json\n([\s\S]*?)\n```/)[1]).thread_id;
  await t.ghDeliver({ to: 'muse', thread_id: tid, text: 'quick answer' });
  const a = await ask;
  assert.equal(a.body.timed_out, false);
  assert.equal(a.body.reply.text, 'quick answer');
  assert.equal(a.body.reply.sender, 'duet');
});

test('bridge failure is stored (not swallowed) and the daily cron retries, at most 3 tries', async () => {
  t.out.fail.gh = 1;
  const r = await t.call('POST', '/api/v1/messages', { body: { to: 'duet', text: 'during outage' } });
  assert.equal(r.status, 201);
  assert.equal(r.body.hooks.bridge, 'error:GITHUB_HTTP_500');
  assert.equal(r.body.notified, false);
  const unauth = await t.call('GET', '/cron/daily', { key: 'nope' });
  assert.deepEqual([unauth.status, unauth.body.code], [401, 'CRON_UNAUTHORIZED']);
  const c = await t.call('GET', '/cron/daily', { key: 'test-cron' });
  const mine = c.body.retried.find((x) => x.id === r.body.message.id);
  assert.match(mine.bridge, /^ok:comment_/);
  const [row] = (await t.db.query(`SELECT bridge_status, bridge_attempts FROM messages WHERE id = $1`, [Number(r.body.message.id)])).rows;
  assert.equal(row.bridge_attempts, 2);
  t.out.fail.gh = 99;
  const stuck = await t.call('POST', '/api/v1/messages', { body: { to: 'duet', text: 'long outage' } });
  for (let i = 0; i < 4; i++) await t.call('GET', '/cron/daily', { key: 'test-cron' });
  t.out.fail.gh = 0;
  const [s] = (await t.db.query(`SELECT bridge_status, bridge_attempts FROM messages WHERE id = $1`, [Number(stuck.body.message.id)])).rows;
  assert.deepEqual(s, { bridge_status: 'error:GITHUB_HTTP_500', bridge_attempts: 3 });
});

test('bridge not configured: recorded as error:NOT_CONFIGURED', async () => {
  const keep = process.env.RELAY_GITHUB_TOKEN; delete process.env.RELAY_GITHUB_TOKEN;
  const r = await t.call('POST', '/api/v1/messages', { body: { to: 'duet', text: 'no token' } });
  process.env.RELAY_GITHUB_TOKEN = keep;
  assert.equal(r.body.hooks.bridge, 'error:NOT_CONFIGURED(RELAY_GITHUB_TOKEN)');
  const [row] = (await t.db.query(`SELECT bridge_status FROM messages WHERE id = $1`, [Number(r.body.message.id)])).rows;
  assert.equal(row.bridge_status, 'error:NOT_CONFIGURED(RELAY_GITHUB_TOKEN)');
});

test('retention: bytes dropped after 14 days, metadata stays, download answers 410 ATTACHMENT_EXPIRED', async () => {
  const r = await t.call('POST', '/api/v1/messages', { body: { text: 'old file', attachments: [{ filename: 'o.bin', content_base64: b64('old') }] } });
  const fresh = await t.call('POST', '/api/v1/messages', { body: { text: 'new file', attachments: [{ filename: 'n.bin', content_base64: b64('new') }] } });
  const oldId = r.body.message.attachments[0].id;
  await t.db.query(`UPDATE attachments SET created_at = now() - interval '15 days' WHERE id = $1`, [oldId]);
  const c = await t.call('GET', '/cron/daily', { key: 'test-cron' });
  assert.equal(c.body.purge.purged, 1);
  assert.equal(c.body.purge.bytes_freed, 3);
  const d = await t.call('GET', `/api/v1/files/${oldId}`);
  assert.deepEqual([d.status, d.body.code], [410, 'ATTACHMENT_EXPIRED']);
  const ok = await t.call('GET', `/api/v1/files/${fresh.body.message.attachments[0].id}`);
  assert.equal(ok.status, 200); assert.equal(ok.body, 'new');
  const th = await t.call('GET', `/api/v1/threads/${r.body.message.thread_id}`);
  assert.deepEqual([th.body.messages[0].attachments[0].expired, th.body.messages[0].attachments[0].sha256], [true, sha(Buffer.from('old'))]);
});

test('openapi says 1.2.0 and lists the new path and fields', async () => {
  const o = (await t.call('GET', '/openapi.json', { key: null })).body;
  assert.equal(o.info.version, '1.2.0');   // 0.3.0 (mashu)
  assert.ok(o.paths['/api/v1/messages/processed']);
  assert.ok(o.components.schemas.Message.properties.recipient);
});

test('migration is safe to run again on every cold start', async () => {
  const { neonLike } = await import('./harness.js');
  t.store._setSqlForTest(neonLike(t.db));
  await t.store.ensureSchema();
  await t.store.ensureSchema();
  const s = await t.call('GET', '/api/v1/signal');
  assert.equal(s.status, 200);
  const bad = await t.db.query(`SELECT count(*)::int AS n FROM messages WHERE recipient IS NULL`);
  assert.equal(bad.rows[0].n, 0);
});
