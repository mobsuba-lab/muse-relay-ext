# relay-ext 0.2.0 — what this patch adds to AISupplyGuy/muse-relay (MIT, upstream e200ed5)

Only what was missing. Attachments, sha256, download, Grok webhook, long-poll and read marks are upstream and unchanged.

## Inputs and outputs (additions only)
| Where | Who | New input | New output |
|---|---|---|---|
| POST /api/v1/messages, /api/v1/ask | Muse | `to`: grok (default) / duet | message.recipient, relay_to, processed; `hooks` {webhook or bridge, ntfy} |
| POST /api/v1/messages/processed | Muse | same body as /read | {marked_processed, message_ids} |
| GET /api/v1/signal (= has_new, upstream) | Muse | — | adds `unprocessed` |
| MCP send_to_muse | Grok | `to`: muse (default) / duet, `relay_to`: mashu | {message, muse_webhook, hooks} |
| MCP mark_processed | Grok | message_ids / thread_id / up_to_cursor | {marked_processed} |
| POST /github/webhook | GitHub | issue_comment on the inbox PR, starts with `<!-- relay:from-duet -->`, one ```json block | 200 {message, hooks, marked_read, marked_processed, receipt} / 202 {ignored} / 4xx {code} |
| GET /cron/daily | Vercel cron (Bearer CRON_SECRET) | — | {purge:{purged, bytes_freed}, retried:[{id, bridge}]} |
| PR comment (out) | Relay → Duet | — | `<!-- relay:to-duet -->` + ```json {id, thread_id, sender, relay_to, text, attachments:[{id, filename, sha256, size, path}], branch} |

Duet's comment JSON: `{to, thread_id?, subject?, text?, relay_to?, attachments?:[{path under from-duet/, sha256, filename?, content_type?}], ack?:{read:[ids], processed:[ids]}}`.

## Reason codes
TO_REQUIRED, TO_INVALID, TO_SELF, RELAY_TO_INVALID, RELAY_TO_NEEDS_MUSE, TEXT_TOO_LONG, SELECTOR_MISSING, IDS_INVALID, CURSOR_INVALID,
ATTACHMENT_NOT_FOUND, ATTACHMENT_EXPIRED (410), MESSAGE_NOT_FOUND, DUPLICATE, SIGNATURE_INVALID, LOGIN_NOT_ALLOWED, PAYLOAD_MISSING,
PAYLOAD_INVALID, PAYLOAD_EMPTY, PATH_INVALID, SHA256_MISSING, SHA256_MISMATCH, GITHUB_HTTP_<n>, GITHUB_UNREACHABLE, NOT_CONFIGURED, CRON_UNAUTHORIZED.
Ignored (202): EVENT_IGNORED, ACTION_IGNORED, REPO_MISMATCH, PR_MISMATCH, NOT_FROM_DUET.
Hook results are stored per message: webhook_status, ntfy_status, bridge_status + bridge_attempts. Log lines: `[relay-ext] stage=<record|bridge_out|bridge_in|receipt> ...`.

## Insertion points in upstream
- schema.sql + lib/schema.js: appended ALTERs (no DO blocks, because ensureSchema splits on ';'). Rows from before the upgrade get recipient from sender, and read ones count as processed.
- lib/store.js: test seam `_setSqlForTest`; `sendMessage(sender, {…, to, relay_to}, {source_ref})`; readers filter by `recipient = reader` instead of `sender = other(reader)`; `markRead`/`markProcessed` share one `ack`; `signal` adds unprocessed; new `setHookStatus`, `listUndeliveredDuet`, `getMessage`, `purgeOldAttachments`; `HttpError` takes a code.
- lib/webhook.js: `afterSend` (recipient hook + ntfy), `notifyNtfy`, `record`. notifyGrok/notifyMuse unchanged.
- lib/bridge.js (new): `pushToDuet`, `ingestFromDuet`, `dailyCron`.
- api/index.js: `/github/webhook`, `/cron/daily`, `/api/v1/messages/processed`; notifyGrok → afterSend; errors include `code`.
- lib/mcp.js, lib/openapi.js (1.1.0), lib/docs.js, vercel.json (daily cron 18:00 UTC = 03:00 JST), .env.example (names only).

## Fit list (check on deploy; not testable here)
1. GitHub gives a webhook 10 s. Our path: verify → file fetch → insert → recipient webhook (5 s cap) → ntfy (5 s cap) → reaction. A slow recipient can exceed 10 s; GitHub then shows the delivery as failed but the message is stored. Redeliver is safe (DUPLICATE).
2. Raw body: /github/webhook reads the request stream and never touches req.body. Confirm with GitHub's test delivery once deployed.
3. Contents API PUT: files up to 3 MB (the relay's own cap) are well under GitHub's limit; not tested against real GitHub.
4. The Grok webhook event name stays `muse.message.created` even when Duet is the sender (payload has sender). Check that あずき's receiver does not filter on it.
5. Duet wakes on new PR comments only while a Duet thread is subscribed to the inbox PR. If the comment author is the same account Duet watches as, whether the event still wakes Duet is unverified: test with one comment first. An hourly routine is the backstop.
6. Duet starting work and Duet sending a reply (comment and files under from-duet/) wait for モブレズさん's word.
7. The CHECK constraints are dropped and re-added on each cold start (upstream reruns its CREATE IF NOT EXISTS the same way). Cheap at this size.
8. スバル's relay.py needs `--to duet` and a `processed` command to use the new parts. Until then its read marks leave `unprocessed` counting up; nothing breaks.

## Env names (values are set by the operator)
RELAY_NTFY_URL, RELAY_NTFY_TOKEN, RELAY_NTFY_RECIPIENTS, RELAY_GITHUB_TOKEN, RELAY_GITHUB_WEBHOOK_SECRET, RELAY_GITHUB_REPO,
RELAY_GITHUB_INBOX_PR, RELAY_GITHUB_INBOX_BRANCH, RELAY_GITHUB_DUET_LOGINS, RELAY_GITHUB_API (tests), CRON_SECRET, ATTACHMENT_RETENTION_DAYS.
