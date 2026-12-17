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

/** Recon tables (T03 users/sessions, T04 per-user API keys, T05 mailboxes). Idempotent via IF NOT EXISTS. */
const RECON_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at TEXT NOT NULL,
  used_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_tokens_email_created ON login_tokens(email, created_at);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL,
  revoked_at TEXT, created_at TEXT NOT NULL, user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS api_keys_user (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_user ON api_keys_user(user_id);
CREATE TABLE IF NOT EXISTS mailboxes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, local_part TEXT NOT NULL, domain TEXT NOT NULL,
  address TEXT NOT NULL UNIQUE, display_name TEXT, created_at TEXT NOT NULL, released_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mailboxes_user ON mailboxes(user_id);
CREATE TABLE IF NOT EXISTS message_mailboxes (
  email_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, PRIMARY KEY (email_id, mailbox_id)
);
CREATE INDEX IF NOT EXISTS idx_message_mailboxes_mailbox ON message_mailboxes(mailbox_id);
CREATE INDEX IF NOT EXISTS idx_message_mailboxes_email ON message_mailboxes(email_id);
`;

/** T13 per-user webhooks. secret_enc is a JSON blob with the AES-256-GCM parts of the whsec_ key. */
const WEBHOOKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS webhooks_user (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, url TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '[]', mailbox_ids_json TEXT,
  secret_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, deleted_at TEXT);
CREATE INDEX IF NOT EXISTS webhooks_user_user_id_idx ON webhooks_user(user_id);
`;

/** Workflow-builder P1: orgs, rule revisions, org audit log (mirror of migrations/pg/0004_workflow_p1.sql). */
const WORKFLOW_P1_SCHEMA = `
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS org_members (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  created_at TEXT NOT NULL, UNIQUE (org_id, user_id));
CREATE INDEX IF NOT EXISTS org_members_user_id_idx ON org_members(user_id);
CREATE TABLE IF NOT EXISTS rule_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT NOT NULL, org_id TEXT,
  version INTEGER NOT NULL, snapshot_json TEXT NOT NULL, diff_json TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','hermes','system')),
  actor_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('form','api','toggle','canvas','ai_proposal','system')),
  proposal_id TEXT, ts TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS rule_revisions_rule_id_idx ON rule_revisions(rule_id);
CREATE INDEX IF NOT EXISTS rule_revisions_org_id_idx ON rule_revisions(org_id);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT, ts TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','hermes','system')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('rule.create','rule.update','rule.enable','rule.disable','rule.delete','proposal.create','proposal.revise','proposal.reject')),
  target_type TEXT NOT NULL, target_id TEXT NOT NULL, diff_json TEXT,
  source TEXT CHECK (source IN ('form','api','toggle','canvas','ai_proposal','system')));
CREATE INDEX IF NOT EXISTS audit_log_org_id_idx ON audit_log(org_id);
CREATE INDEX IF NOT EXISTS audit_log_target_idx ON audit_log(target_type, target_id);
`;

/** P3.5: AI rule proposals (mirror of migrations/pg/0006_rule_proposals.sql). */
const RULE_PROPOSALS_SCHEMA = `
CREATE TABLE IF NOT EXISTS rule_proposals (
  id TEXT PRIMARY KEY, org_id TEXT, rule_id TEXT, base_version INTEGER,
  source_email_id TEXT NOT NULL, instruction TEXT,
  input_kind TEXT NOT NULL DEFAULT 'suggest' CHECK (input_kind IN ('suggest','text','comment','voice')),
  proposed_rule_json TEXT NOT NULL, diff_json TEXT, validation_json TEXT, dry_run_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded','failed','stale')),
  proposed_by_actor_type TEXT NOT NULL CHECK (proposed_by_actor_type IN ('user','hermes','system')),
  proposed_by_actor_id TEXT NOT NULL,
  decided_by_user_id TEXT, decision_note TEXT,
  created_at TEXT NOT NULL, decided_at TEXT);
CREATE INDEX IF NOT EXISTS rule_proposals_org_idx ON rule_proposals(org_id);
CREATE INDEX IF NOT EXISTS rule_proposals_email_idx ON rule_proposals(source_email_id);
CREATE INDEX IF NOT EXISTS rule_proposals_rule_idx ON rule_proposals(rule_id);
`;

/** Columns added after the initial schema. ALTERs are guarded so migrate() is idempotent. */
const INBOUND_EXTRA_COLUMNS: [string, string][] = [
  ["read_at", "TEXT"],
  ["thread_key", "TEXT"],
  ["deleted_at", "TEXT"],
  ["processing_status", "TEXT"],
  ["processing_error", "TEXT"],
  ["processed_at", "TEXT"],
];

/** SQLite FTS5 index over inbound subject/from/text, kept in sync by triggers. */
const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS inbound_fts USING fts5(subject, from_addr, text, content='inbound', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS inbound_fts_insert AFTER INSERT ON inbound BEGIN
  INSERT INTO inbound_fts(rowid, subject, from_addr, text) VALUES (new.rowid, new.subject, new.from_addr, new.text);
END;
CREATE TRIGGER IF NOT EXISTS inbound_fts_delete AFTER DELETE ON inbound BEGIN
  INSERT INTO inbound_fts(inbound_fts, rowid, subject, from_addr, text) VALUES ('delete', old.rowid, old.subject, old.from_addr, old.text);
END;
CREATE TRIGGER IF NOT EXISTS inbound_fts_update AFTER UPDATE ON inbound BEGIN
  INSERT INTO inbound_fts(inbound_fts, rowid, subject, from_addr, text) VALUES ('delete', old.rowid, old.subject, old.from_addr, old.text);
  INSERT INTO inbound_fts(rowid, subject, from_addr, text) VALUES (new.rowid, new.subject, new.from_addr, new.text);
END;
`;

/** Normalize a subject into a thread key: strip re:/fwd: prefixes and collapse whitespace. */
export function threadKeyFor(subject: string | null | undefined): string {
  return (subject ?? "").toLowerCase().replace(/^(re|fwd?|aw)(\[\d+\])?\s*:/g, "").trim().replace(/\s+/g, " ");
}

/** Idempotent schema evolution: extra columns, FTS index + backfill. Safe to run on every boot and repeatedly. */
export function migrate(db: Db): void {
  db.exec(RECON_SCHEMA);
  db.exec(WEBHOOKS_SCHEMA);
  db.exec(WORKFLOW_P1_SCHEMA);
  db.exec(RULE_PROPOSALS_SCHEMA);
  const cols = new Set((db.prepare("PRAGMA table_info(inbound)").all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of INBOUND_EXTRA_COLUMNS) {
    if (!cols.has(name)) db.exec(`ALTER TABLE inbound ADD COLUMN ${name} ${type}`);
  }
  migrateWorkflowP1Columns(db);
  migrateRuleSourceCanvas(db);
  migrateProposalAuditActions(db);
  migrateRerunAudit(db);
  const ftsMissing = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbound_fts'").get();
  db.exec(FTS_SCHEMA);
  if (ftsMissing) db.exec("INSERT INTO inbound_fts(inbound_fts) VALUES('rebuild')");
  // Backfill thread keys for rows imported before the column existed.
  const rows = db.prepare("SELECT id, subject FROM inbound WHERE thread_key IS NULL").all() as { id: string; subject: string | null }[];
  if (rows.length) {
    const upd = db.prepare("UPDATE inbound SET thread_key=? WHERE id=?");
    for (const r of rows) upd.run(threadKeyFor(r.subject), r.id);
  }
  // Backfill processing_status for rows imported before the columns existed
  // (same precedence as recomputeProcessing: error > pending > processed). Only
  // touches NULL rows, so re-running migrate() is a no-op.
  db.exec(`
    UPDATE inbound SET processing_status='skipped' WHERE processing_status IS NULL AND status IN ('ignored','quarantined');
    UPDATE inbound SET processing_status='error',
      processing_error=COALESCE(
        (SELECT w.error FROM workflow_runs w JOIN events e ON e.id=w.event_id WHERE e.email_id=inbound.id AND w.status='failed' AND w.error IS NOT NULL ORDER BY w.id LIMIT 1),
        (SELECT d.last_error FROM deliveries d WHERE d.email_id=inbound.id AND d.status='failed' AND d.last_error IS NOT NULL ORDER BY d.id LIMIT 1))
    WHERE processing_status IS NULL AND (
      EXISTS(SELECT 1 FROM workflow_runs w JOIN events e ON e.id=w.event_id WHERE e.email_id=inbound.id AND w.status='failed') OR
      EXISTS(SELECT 1 FROM deliveries d WHERE d.email_id=inbound.id AND d.status='failed'));
    UPDATE inbound SET processing_status='pending' WHERE processing_status IS NULL AND
      EXISTS(SELECT 1 FROM deliveries d WHERE d.email_id=inbound.id AND d.status='pending');
    UPDATE inbound SET processing_status='processed',
      processed_at=(
        SELECT MAX(x) FROM (
          SELECT d.updated_at AS x FROM deliveries d WHERE d.email_id=inbound.id AND d.status='ok'
          UNION ALL
          SELECT w.ts AS x FROM workflow_runs w JOIN events e ON e.id=w.event_id WHERE e.email_id=inbound.id AND w.status='ok'
        )
      )
    WHERE processing_status IS NULL AND (
      EXISTS(SELECT 1 FROM deliveries d WHERE d.email_id=inbound.id AND d.status='ok') OR
      EXISTS(SELECT 1 FROM workflow_runs w JOIN events e ON e.id=w.event_id WHERE e.email_id=inbound.id AND w.status='ok'));
    UPDATE inbound SET processing_status='unprocessed' WHERE processing_status IS NULL;
  `);
}

/**
 * P1 column/backfill pass for pre-existing sqlite databases (mirror of the pg
 * 0004 migration's guarded sections). The rules table may not exist yet on a
 * fresh db (created later by recon/rules-schema.ts with the columns included);
 * every step is conditional, so re-running is a no-op.
 */
function migrateWorkflowP1Columns(db: Db): void {
  const now = new Date().toISOString();
  const tableExists = (name: string): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  // Personal org + owner membership per user (guarded: users without any membership).
  db.exec(`
    INSERT INTO orgs (id, name, created_at)
    SELECT 'org_' || substr(u.id, 5), u.email || ' (personal)', '${now}'
    FROM users u WHERE NOT EXISTS (SELECT 1 FROM org_members om WHERE om.user_id = u.id);
    INSERT INTO org_members (org_id, user_id, role, created_at)
    SELECT 'org_' || substr(u.id, 5), u.id, 'owner', '${now}'
    FROM users u WHERE NOT EXISTS (SELECT 1 FROM org_members om WHERE om.user_id = u.id);
  `);
  const addCol = (table: string, col: string, ddl: string): void => {
    const has = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
    if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  };
  addCol("api_keys_user", "org_id", "TEXT");
  db.exec("UPDATE api_keys_user SET org_id = (SELECT om.org_id FROM org_members om WHERE om.user_id = api_keys_user.user_id AND om.role = 'owner' LIMIT 1) WHERE org_id IS NULL");
  if (tableExists("rules")) {
    addCol("rules", "version", "INTEGER NOT NULL DEFAULT 1");
    addCol("rules", "org_id", "TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS rules_org_id_idx ON rules(org_id)");
    db.exec("UPDATE rules SET org_id = (SELECT om.org_id FROM org_members om WHERE om.user_id = rules.user_id AND om.role = 'owner' LIMIT 1) WHERE org_id IS NULL");
  }
}

/** P3: widen the revision/audit `source` CHECK to admit 'canvas' (sqlite cannot ALTER a CHECK; rebuild guarded). */
function migrateRuleSourceCanvas(db: Db): void {
  const rebuild = (table: string, cols: string, ddl: string, indexes: string[]): void => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql: string } | undefined;
    if (!row || row.sql.includes("'canvas'")) return;
    db.exec(`CREATE TABLE ${table}_p3 (id INTEGER PRIMARY KEY AUTOINCREMENT, ${ddl});
INSERT INTO ${table}_p3 (${cols}) SELECT ${cols} FROM ${table};
DROP TABLE ${table};
ALTER TABLE ${table}_p3 RENAME TO ${table};`);
    for (const ix of indexes) db.exec(`CREATE INDEX IF NOT EXISTS ${ix}`);
  };
  rebuild(
    "rule_revisions",
    "rule_id, org_id, version, snapshot_json, diff_json, actor_type, actor_id, source, proposal_id, ts",
    `rule_id TEXT NOT NULL, org_id TEXT, version INTEGER NOT NULL, snapshot_json TEXT NOT NULL, diff_json TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','hermes','system')), actor_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('form','api','toggle','canvas','ai_proposal','system')), proposal_id TEXT, ts TEXT NOT NULL`,
    ["rule_revisions_rule_id_idx ON rule_revisions(rule_id)", "rule_revisions_org_id_idx ON rule_revisions(org_id)"],
  );
  rebuild(
    "audit_log",
    "org_id, ts, actor_type, actor_id, action, target_type, target_id, diff_json, source",
    `org_id TEXT, ts TEXT NOT NULL, actor_type TEXT NOT NULL CHECK (actor_type IN ('user','hermes','system')), actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('rule.create','rule.update','rule.enable','rule.disable','rule.delete')),
  target_type TEXT NOT NULL, target_id TEXT NOT NULL, diff_json TEXT,
  source TEXT CHECK (source IN ('form','api','toggle','canvas','ai_proposal','system'))`,
    ["audit_log_org_id_idx ON audit_log(org_id)", "audit_log_target_idx ON audit_log(target_type, target_id)"],
  );
}

/**
 * P3.5: widen the audit_log `action` CHECK to the proposal lifecycle actions
 * (sqlite cannot ALTER a CHECK; same guarded rebuild as migrateRuleSourceCanvas).
 */
function migrateProposalAuditActions(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_log'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'proposal.reject'")) return;
  db.exec(`CREATE TABLE audit_log_p35 (id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT, ts TEXT NOT NULL, actor_type TEXT NOT NULL CHECK (actor_type IN ('user','hermes','system')), actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('rule.create','rule.update','rule.enable','rule.disable','rule.delete','proposal.create','proposal.revise','proposal.reject')),
  target_type TEXT NOT NULL, target_id TEXT NOT NULL, diff_json TEXT,
  source TEXT CHECK (source IN ('form','api','toggle','canvas','ai_proposal','system')));
INSERT INTO audit_log_p35 (org_id, ts, actor_type, actor_id, action, target_type, target_id, diff_json, source)
  SELECT org_id, ts, actor_type, actor_id, action, target_type, target_id, diff_json, source FROM audit_log;
DROP TABLE audit_log;
ALTER TABLE audit_log_p35 RENAME TO audit_log;`);
  db.exec("CREATE INDEX IF NOT EXISTS audit_log_org_id_idx ON audit_log(org_id)");
  db.exec("CREATE INDEX IF NOT EXISTS audit_log_target_idx ON audit_log(target_type, target_id)");
}

/**
 * P3.6: widen the audit source CHECK to 'ui'/'ios' and the audit action CHECK to
 * 'message.rerun_rules' (sqlite cannot ALTER a CHECK; same guarded rebuild).
 */
function migrateRerunAudit(db: Db): void {
  const rebuild = (table: string, tmp: string, cols: string, ddl: string, indexes: string[], marker: string): void => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql: string } | undefined;
    if (!row || row.sql.includes(`'${marker}'`)) return;
    db.exec(`CREATE TABLE ${tmp} (id INTEGER PRIMARY KEY AUTOINCREMENT, ${ddl});
INSERT INTO ${tmp} (${cols}) SELECT ${cols} FROM ${table};
DROP TABLE ${table};
ALTER TABLE ${tmp} RENAME TO ${table};`);
    for (const ix of indexes) db.exec(`CREATE INDEX IF NOT EXISTS ${ix}`);
  };
  const sources = "'form','api','toggle','canvas','ai_proposal','ui','ios','system'";
  const actions = "'rule.create','rule.update','rule.enable','rule.disable','rule.delete','proposal.create','proposal.revise','proposal.reject','message.rerun_rules'";
  rebuild(
    "rule_revisions",
    "rule_revisions_p36",
    "rule_id, org_id, version, snapshot_json, diff_json, actor_type, actor_id, source, proposal_id, ts",
    `rule_id TEXT NOT NULL, org_id TEXT, version INTEGER NOT NULL, snapshot_json TEXT NOT NULL, diff_json TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','hermes','system')), actor_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN (${sources})), proposal_id TEXT, ts TEXT NOT NULL`,
    ["rule_revisions_rule_id_idx ON rule_revisions(rule_id)", "rule_revisions_org_id_idx ON rule_revisions(org_id)"],
    "ios",
  );
  rebuild(
    "audit_log",
    "audit_log_p36",
    "org_id, ts, actor_type, actor_id, action, target_type, target_id, diff_json, source",
    `org_id TEXT, ts TEXT NOT NULL, actor_type TEXT NOT NULL CHECK (actor_type IN ('user','hermes','system')), actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (${actions})),
  target_type TEXT NOT NULL, target_id TEXT NOT NULL, diff_json TEXT,
  source TEXT CHECK (source IN (${sources}))`,
    ["audit_log_org_id_idx ON audit_log(org_id)", "audit_log_target_idx ON audit_log(target_type, target_id)"],    "message.rerun_rules",
  );
}

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export const nowIso = (): string => new Date().toISOString();
