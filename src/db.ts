import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sends (
  id TEXT PRIMARY KEY, ses_message_id TEXT, api_key TEXT, from_addr TEXT NOT NULL, to_json TEXT NOT NULL,
  subject TEXT, created_at TEXT NOT NULL, last_event TEXT NOT NULL DEFAULT 'sent', last_event_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sends_ses ON sends(ses_message_id);
CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT NOT NULL, api_key TEXT NOT NULL, send_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (key, api_key)
);
CREATE TABLE IF NOT EXISTS suppressions (address TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbound (
  id TEXT PRIMARY KEY, s3_key TEXT NOT NULL UNIQUE, message_id TEXT, from_addr TEXT NOT NULL,
  to_json TEXT NOT NULL, cc_json TEXT NOT NULL, received_for_json TEXT NOT NULL, subject TEXT,
  text TEXT, html TEXT, text_truncated INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL,
  verdicts_json TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, received_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY, email_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
  disposition TEXT, content_id TEXT, size INTEGER NOT NULL, sha256 TEXT NOT NULL, object_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_email ON attachments(email_id);
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, email_id TEXT NOT NULL, target TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
  last_http_status INTEGER, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (email_id, target)
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, ts TEXT NOT NULL, email_id TEXT,
  source TEXT NOT NULL, subject TEXT, data_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_type_ts ON events(type, ts);
CREATE INDEX IF NOT EXISTS idx_events_email ON events(email_id);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, workflow TEXT NOT NULL, event_id TEXT, event_type TEXT NOT NULL,
  action TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, ts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_tags (
  email_id TEXT NOT NULL, tag TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (email_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_wfruns_workflow ON workflow_runs(workflow, ts);
`;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return db;
}

export const nowIso = (): string => new Date().toISOString();
