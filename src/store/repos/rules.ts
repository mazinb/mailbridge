import type { Db, Row } from "../db/types.js";

/**
 * T12 workflow-rules store (recon P6b): user rules, per-user encrypted secrets
 * (metadata + cipher parts only — values live only inside src/recon/secrets.ts),
 * rule run audit trail, and derived (unlocked) attachments.
 *
 * Dialect notes (mirror repos/runs.ts): SQL is $1..$n. The pg mirror migration
 * (migrations/pg/0002_rules.sql) keeps the sqlite shapes — TEXT json columns,
 * INTEGER booleans, TEXT timestamps — so both stores return identical rows and
 * the normalization below (booleans, parsed JSON, numeric ids) is unconditional.
 * rule_runs.id is INTEGER (sqlite rowid) / BIGINT identity (pg) and is always
 * normalized to a number at this read site.
 */

// ---------- rules ----------

export interface RuleRecord {
  id: string;
  user_id: string;
  org_id: string | null;
  mailbox_id: string | null;
  name: string;
  enabled: boolean;
  /** Bumped on every mutation (P1); starts at 1. */
  version: number;
  priority: number;
  trigger: string;
  match: Record<string, unknown>;
  actions: Record<string, unknown>[];
  created_at: string;
  updated_at: string;
}

/** Normalize a driver row: enabled boolean, JSON columns parsed, numbers. */
function toRule(r: Row): RuleRecord {
  const j = (v: unknown, d: unknown) => {
    try {
      return typeof v === "string" ? (JSON.parse(v) as Record<string, unknown>) : ((v ?? d) as Record<string, unknown>);
    } catch {
      return d as Record<string, unknown>;
    }
  };
  return {
    id: String(r.id),
    user_id: String(r.user_id),
    org_id: (r.org_id as string | null) ?? null,
    mailbox_id: (r.mailbox_id as string | null) ?? null,
    name: String(r.name),
    enabled: Boolean(Number(r.enabled)),
    version: Number(r.version ?? 1),
    priority: Number(r.priority),
    trigger: String(r.trigger),
    match: j(r.match_json, {}),
    actions: j(r.actions_json, []) as unknown as Record<string, unknown>[],
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

export interface RuleFilter {
  /** Owner scope; omit for admin/all. Matches the owner's own rules AND rules
   *  shared via one of their orgs (P1) — with the 1:1 personal-org backfill this
   *  is exactly the pre-P1 per-user visibility. */
  user_id?: string;
  /** Mailbox scope: rules bound to it plus unbound (all-mailboxes) ones. */
  mailbox_id?: string;
}

export async function listRules(db: Db, f: RuleFilter): Promise<RuleRecord[]> {
  const where: string[] = ["deleted_at IS NULL"];
  const params: unknown[] = [];
  if (f.user_id !== undefined) {
    // own OR org-shared; the same user id binds twice ($n, $n+1)
    params.push(f.user_id);
    const a = params.length;
    params.push(f.user_id);
    const b = params.length;
    where.push(`(user_id = $${a} OR org_id IN (SELECT org_id FROM org_members WHERE user_id = $${b}))`);
  }
  if (f.mailbox_id !== undefined) {
    params.push(f.mailbox_id);
    where.push("(mailbox_id = $" + params.length + " OR mailbox_id IS NULL)");
  }
  const rows = await db.query("SELECT * FROM rules WHERE " + where.join(" AND ") + " ORDER BY priority ASC, created_at ASC", params);
  return rows.map(toRule);
}

export async function getRuleById(db: Db, id: string): Promise<RuleRecord | undefined> {
  const r = await db.one("SELECT * FROM rules WHERE id = $1 AND deleted_at IS NULL", [id]);
  return r ? toRule(r) : undefined;
}

/** Same, but also returns soft-deleted rows (revision history outlives the rule). */
export async function getRuleByIdAny(db: Db, id: string): Promise<RuleRecord | undefined> {
  const r = await db.one("SELECT * FROM rules WHERE id = $1", [id]);
  return r ? toRule(r) : undefined;
}

export interface NewRule {
  id: string;
  user_id: string;
  /** Owning org (personal org in P1); null until stamped. */
  org_id?: string | null;
  mailbox_id: string | null;
  name: string;
  enabled: boolean;
  priority: number;
  trigger: string;
  match: Record<string, unknown>;
  actions: Record<string, unknown>[];
  created_at: string;
  updated_at: string;
}

export async function insertRule(db: Db, r: NewRule): Promise<void> {
  // enabled is an INTEGER column on both stores: bind 1/0, never a bare boolean.
  // match/actions live in TEXT json columns: pre-stringified so the array shape
  // survives pg's native pg-array serialization (sqlite adapter passes strings through).
  // version starts at 1 (column default; bound explicitly so old schema-less rows stay consistent).
  await db.query(
    "INSERT INTO rules (id, user_id, org_id, mailbox_id, name, enabled, priority, trigger, match_json, actions_json, version, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$11,$12)",
    [r.id, r.user_id, r.org_id ?? null, r.mailbox_id, r.name, r.enabled ? 1 : 0, r.priority, r.trigger, JSON.stringify(r.match), JSON.stringify(r.actions), r.created_at, r.updated_at],
  );
}

export interface RulePatch {
  name: string;
  mailbox_id: string | null;
  enabled: boolean;
  priority: number;
  match: Record<string, unknown>;
  actions: Record<string, unknown>[];
  updated_at: string;
}

/**
 * Update + version bump (every mutation increments). With expectedVersion set the
 * UPDATE also matches on the current version: no row -> optimistic-lock conflict
 * (caller turns that into 409 version_conflict). Returns the new version.
 */
export async function updateRule(db: Db, id: string, p: RulePatch, expectedVersion?: number): Promise<number | undefined> {
    const sql =
    "UPDATE rules SET name=$1, mailbox_id=$2, enabled=$3, priority=$4, match_json=$5, actions_json=$6, updated_at=$7, version=version+1 WHERE id=$8" +
    (expectedVersion === undefined ? "" : " AND version=$9") +
    " RETURNING version";
  const params: unknown[] = [
    p.name,
    p.mailbox_id,
    p.enabled ? 1 : 0,
    p.priority,
    JSON.stringify(p.match),
    JSON.stringify(p.actions),
    p.updated_at,
    id,
  ];
  if (expectedVersion !== undefined) params.push(expectedVersion);
  const rows = await db.query(sql, params);
  return rows.length > 0 ? Number(rows[0]!.version) : undefined;
}

/** Soft-delete (audit trail keeps the row; run history joins on id). Bumps version; returns it. */
export async function softDeleteRule(db: Db, id: string, deletedAt: string): Promise<number | undefined> {
  const rows = await db.query("UPDATE rules SET deleted_at = $1, enabled = 0, version = version + 1 WHERE id = $2 AND deleted_at IS NULL RETURNING version", [
    deletedAt,
    id,
  ]);
  return rows.length > 0 ? Number(rows[0]!.version) : undefined;
}

/** Enabled, live rules of one owner, priority order (rule runner). */
export async function enabledRulesForOwner(db: Db, userId: string): Promise<RuleRecord[]> {
  const rows = await db.query("SELECT * FROM rules WHERE user_id = $1 AND enabled = 1 AND deleted_at IS NULL ORDER BY priority ASC, created_at ASC", [userId]);
  return rows.map(toRule);
}

/** Owner of an active mailbox, for rule mailbox validation. */
export async function mailboxOwnerId(db: Db, mailboxId: string): Promise<string | undefined> {
  const r = await db.one("SELECT user_id FROM mailboxes WHERE id = $1 AND released_at IS NULL", [mailboxId]);
  return r ? String(r.user_id) : undefined;
}

/** Does the given active mailbox belong to the given user (API list filter)? */
export async function mailboxOwnedBy(db: Db, mailboxId: string, userId: string): Promise<boolean> {
  return !!(await db.one("SELECT 1 AS x FROM mailboxes WHERE id = $1 AND user_id = $2", [mailboxId, userId]));
}

// ---------- secrets (metadata + cipher parts; never the plaintext) ----------

export interface SecretRecord {
  id: string;
  user_id: string;
  name: string;
  kind: string;
  created_at: string;
}

export interface NewSecret {
  id: string;
  user_id: string;
  name: string;
  kind: string;
  /** AES-256-GCM parts, already encoded by the service layer. */
  ciphertext: string;
  iv: string;
  tag: string;
  created_at: string;
}

export async function insertSecret(db: Db, s: NewSecret): Promise<void> {
  await db.query("INSERT INTO secrets (id, user_id, name, kind, ciphertext, iv, tag, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [
    s.id,
    s.user_id,
    s.name,
    s.kind,
    s.ciphertext,
    s.iv,
    s.tag,
    s.created_at,
  ]);
}

export async function listSecrets(db: Db, userId: string | null): Promise<SecretRecord[]> {
  const sql = "SELECT id, user_id, name, kind, created_at FROM secrets WHERE deleted_at IS NULL" + (userId ? " AND user_id = $1" : "") + " ORDER BY created_at DESC";
  return (await db.query(sql, userId ? [userId] : [])) as unknown as SecretRecord[];
}

/** Soft-delete one secret; scoped to the owner unless userId is null (admin). */
export async function softDeleteSecret(db: Db, id: string, deletedAt: string, userId: string | null): Promise<boolean> {
  const rows = userId
    ? await db.query("UPDATE secrets SET deleted_at = $1 WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL RETURNING id", [deletedAt, id, userId])
    : await db.query("UPDATE secrets SET deleted_at = $1 WHERE id = $2 AND deleted_at IS NULL RETURNING id", [deletedAt, id]);
  return rows.length > 0;
}

/** Cipher parts for the engine-side decrypt (service layer owns the key/AEAD). */
export async function secretCipher(db: Db, id: string, userId: string): Promise<{ ciphertext: string; iv: string; tag: string } | undefined> {
  const row = await db.one("SELECT ciphertext, iv, tag FROM secrets WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [id, userId]);
  return row ? { ciphertext: String(row.ciphertext), iv: String(row.iv), tag: String(row.tag) } : undefined;
}

export async function secretExists(db: Db, id: string, userId: string): Promise<boolean> {
  return !!(await db.one("SELECT 1 AS x FROM secrets WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [id, userId]));
}

// ---------- rule_runs ----------

export interface NewRuleRun {
  rule_id: string;
  user_id: string;
  email_id: string | null;
  action: string | null;
  status: string;
  detail: string | null;
  ts: string;
}

export async function insertRuleRun(db: Db, r: NewRuleRun): Promise<void> {
  await db.query("INSERT INTO rule_runs (rule_id, user_id, email_id, action, status, detail, ts) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
    r.rule_id,
    r.user_id,
    r.email_id,
    r.action,
    r.status,
    r.detail,
    r.ts,
  ]);
}

export interface RuleRunRow {
  id: number;
  rule_id: string;
  rule_name: string | null;
  user_id: string;
  email_id: string | null;
  subject: string | null;
  action: string | null;
  status: string;
  detail: string | null;
  ts: string;
  owner?: string | null;
}

/** Outcome rows for one message, newest first (rule test endpoint). */
export async function ruleRunOutcomesForEmail(db: Db, emailId: string, limit = 20): Promise<{ rule_id: string; action: string | null; status: string; detail: string | null; ts: string }[]> {
  const rows = await db.query("SELECT rule_id, action, status, detail, ts FROM rule_runs WHERE email_id = $1 ORDER BY id DESC LIMIT $2", [emailId, limit]);
  return rows.map((r) => ({
    rule_id: String(r.rule_id),
    action: (r.action as string | null) ?? null,
    status: r.status as string,
    detail: (r.detail as string | null) ?? null,
    ts: r.ts instanceof Date ? r.ts.toISOString() : (r.ts as string),
  }));
}

/** Status/detail fold for the processing recompute, oldest data, no join. */
export async function ruleRunStatusesForEmail(db: Db, emailId: string): Promise<{ status: string; detail: string | null }[]> {
  const rows = await db.query("SELECT status, detail FROM rule_runs WHERE email_id = $1", [emailId]);
  return rows.map((r) => ({ status: r.status as string, detail: (r.detail as string | null) ?? null }));
}

/** Prior successful run of one action of one rule on one message — the rerun-rules already-done marker (P3.6). */
export async function hasOkRuleRun(db: Db, ruleId: string, emailId: string, action: string): Promise<boolean> {
  return !!(await db.one("SELECT 1 AS x FROM rule_runs WHERE rule_id = $1 AND email_id = $2 AND action = $3 AND status = 'ok'", [ruleId, emailId, action]));
}

export interface RuleRunFilter {
  user_id?: string;
  email_id?: string;
  rule_id?: string;
  limit: number;
  /** Include the owner's email (admin run-history screen). */
  owner?: boolean;
}

/** Audit page for GET /v1/rule-runs and the run-history screen, newest first. */
export async function listRuleRuns(db: Db, f: RuleRunFilter): Promise<RuleRunRow[]> {
  const owner = f.owner ? ", u.email AS owner" : "";
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.user_id !== undefined) {
    params.push(f.user_id);
    where.push("rr.user_id = $" + params.length);
  }
  for (const [col, key] of [["rr.email_id", "email_id"], ["rr.rule_id", "rule_id"]] as const) {
    const v = f[key];
    if (v !== undefined) {
      params.push(v);
      where.push(col + " = $" + params.length);
    }
  }
  params.push(f.limit);
  const rows = await db.query(
    "SELECT rr.id, rr.rule_id, r.name AS rule_name, rr.user_id, rr.email_id, m.subject, rr.action, rr.status, rr.detail, rr.ts" +
      owner +
      " FROM rule_runs rr LEFT JOIN rules r ON r.id = rr.rule_id LEFT JOIN inbound m ON m.id = rr.email_id" +
      (f.owner ? " LEFT JOIN users u ON u.id = rr.user_id" : "") +
      (where.length ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY rr.id DESC LIMIT $" + params.length,
    params,
  );
  return rows.map((r) => {
    const row: RuleRunRow = {
      id: Number(r.id),
      rule_id: String(r.rule_id),
      rule_name: (r.rule_name as string | null) ?? null,
      user_id: String(r.user_id),
      email_id: (r.email_id as string | null) ?? null,
      subject: (r.subject as string | null) ?? null,
      action: (r.action as string | null) ?? null,
      status: r.status as string,
      detail: (r.detail as string | null) ?? null,
      ts: r.ts instanceof Date ? r.ts.toISOString() : (r.ts as string),
    };
    if (f.owner) row.owner = (r.owner as string | null) ?? null;
    return row;
  });
}

// ---------- derived_attachments ----------

export interface NewDerivedAttachment {
  id: string;
  email_id: string;
  source_attachment_id: string;
  rule_id: string | null;
  filename: string;
  content_type: string;
  size: number;
  sha256: string;
  object_key: string;
  kind: string;
  created_at: string;
}

export async function insertDerivedAttachment(db: Db, a: NewDerivedAttachment): Promise<void> {
  await db.query(
    "INSERT INTO derived_attachments (id, email_id, source_attachment_id, rule_id, filename, content_type, size, sha256, object_key, kind, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [a.id, a.email_id, a.source_attachment_id, a.rule_id, a.filename, a.content_type, a.size, a.sha256, a.object_key, a.kind, a.created_at],
  );
}

/** Has this rule already produced an unlocked copy of this attachment? */
export async function derivedAttachmentIdFor(db: Db, sourceAttachmentId: string, ruleId: string): Promise<string | undefined> {
  const r = await db.one("SELECT id FROM derived_attachments WHERE source_attachment_id = $1 AND rule_id = $2", [sourceAttachmentId, ruleId]);
  return r ? String(r.id) : undefined;
}

/** Metadata listing for GET /v1/messages/:id/derived (no object bytes). */
export async function derivedAttachmentsForEmail(db: Db, emailId: string): Promise<Record<string, unknown>[]> {
  return await db.query(
    "SELECT id, source_attachment_id, filename, content_type, size, sha256, kind, created_at FROM derived_attachments WHERE email_id = $1 ORDER BY created_at",
    [emailId],
  );
}

/** Object pointer for the download endpoint. */
export async function derivedAttachmentFile(
  db: Db,
  id: string,
  emailId: string,
): Promise<{ filename: string; content_type: string; object_key: string } | undefined> {
  const r = await db.one("SELECT filename, content_type, object_key FROM derived_attachments WHERE id = $1 AND email_id = $2", [id, emailId]);
  return r ? { filename: String(r.filename), content_type: String(r.content_type), object_key: String(r.object_key) } : undefined;
}