// Keep in sync with schema.sql (idempotent DDL).
export const SCHEMA_SQL = String.raw`CREATE TABLE IF NOT EXISTS threads (
  id text PRIMARY KEY,
  subject text,
  started_by text NOT NULL CHECK (started_by IN ('muse','grok')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS messages (
  id bigserial PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  sender text NOT NULL CHECK (sender IN ('muse','grok')),
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  webhook_status text
);
CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages(thread_id, id);
CREATE INDEX IF NOT EXISTS messages_unread_idx ON messages(sender, id) WHERE read_at IS NULL;
CREATE TABLE IF NOT EXISTS attachments (
  id text PRIMARY KEY,
  message_id bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename text NOT NULL,
  content_type text NOT NULL,
  size integer NOT NULL,
  sha256 text NOT NULL,
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attachments_message_idx ON attachments(message_id);
CREATE INDEX IF NOT EXISTS messages_grok_thread_idx ON messages(thread_id, id) WHERE sender = 'grok';
-- relay-ext 0.3.0: 'mashu' added to the two CHECKs below (mashu <-> muse only, enforced in lib/store.js).
-- relay-ext 0.2.0: third party "duet" (Claude Duet via GitHub), explicit recipient, two-stage ack, relay_to, hook status.
ALTER TABLE threads DROP CONSTRAINT IF EXISTS threads_started_by_check;
ALTER TABLE threads ADD CONSTRAINT threads_started_by_check CHECK (started_by IN ('muse','grok','duet','mashu'));
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_sender_check;
ALTER TABLE messages ADD CONSTRAINT messages_sender_check CHECK (sender IN ('muse','grok','duet','mashu'));
ALTER TABLE messages ADD COLUMN IF NOT EXISTS recipient text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS processed_at timestamptz;
UPDATE messages SET recipient = CASE sender WHEN 'muse' THEN 'grok' ELSE 'muse' END, processed_at = read_at WHERE recipient IS NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS relay_to text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS ntfy_status text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS bridge_status text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS bridge_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS messages_recipient_unread_idx ON messages(recipient, id) WHERE read_at IS NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS source_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS messages_source_ref_idx ON messages(source_ref) WHERE source_ref IS NOT NULL;
ALTER TABLE attachments ALTER COLUMN data DROP NOT NULL;
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS purged_at timestamptz;
`;
