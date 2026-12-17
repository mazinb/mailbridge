import type { Db, Row } from "../db/types.js";

/**
 * Workflow-builder P1 audit stores: rule_revisions (full snapshot + field diff of
 * every rule mutation) and the org-scoped append-only audit_log. Nothing here
 * updates or deletes; the API surface is insert + read-only listing.
 *
 * Dialect notes (mirror repos/webhooks.ts): snapshot_json/diff_json are JSONB on
 * pg and TEXT on sqlite — writes bind raw objects (the sqlite adapter
 * stringifies, postgres binds jsonb natively; never pre-stringified JSON), reads
 * normalize strings/parsed-JSONB to objects and identity ints to numbers.
 */

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

/** JSON column that is a string on sqlite and already-parsed JSONB on pg. */
function jsonVal(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

export type RuleActorType = "user" | "hermes" | "system";
export type RuleAuditAction =
  | "rule.create"
  | "rule.update"
  | "rule.enable"
  | "rule.disable"
  | "rule.delete"
  | "proposal.create"
  | "proposal.revise"
  | "proposal.reject"
  | "message.rerun_rules";
export type RuleAuditSource = "form" | "api" | "toggle" | "canvas" | "ai_proposal" | "ui" | "ios" | "system";

export interface NewRuleRevision {
  rule_id: string;
  org_id: string | null;
  version: number;
  /** Full rule state AFTER the change. */
  snapshot: Record<string, unknown>;
  /** Field-level before/after; null when there is nothing to diff (fresh create carries all-after entries). */
  diff: Record<string, { before: unknown; after: unknown }> | null;
  actor_type: RuleActorType;
  actor_id: string;
  source: RuleAuditSource;
  proposal_id?: string | null;
  ts: string;
}

export async function insertRuleRevision(db: Db, r: NewRuleRevision): Promise<void> {
  await db.query(
    "INSERT INTO rule_revisions (rule_id, org_id, version, snapshot_json, diff_json, actor_type, actor_id, source, proposal_id, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    [r.rule_id, r.org_id, r.version, r.snapshot, r.diff, r.actor_type, r.actor_id, r.source, r.proposal_id ?? null, r.ts],
  );
}

export interface RuleRevisionRow {
  id: number;
  rule_id: string;
  org_id: string | null;
  version: number;
  snapshot: Record<string, unknown>;
  diff: Record<string, { before: unknown; after: unknown }> | null;
  actor_type: RuleActorType;
  actor_id: string;
  source: RuleAuditSource;
  proposal_id: string | null;
  ts: string;
}

function toRevision(r: Row): RuleRevisionRow {
  return {
    id: Number(r.id),
    rule_id: String(r.rule_id),
    org_id: (r.org_id as string | null) ?? null,
    version: Number(r.version),
    snapshot: (jsonVal(r.snapshot_json) ?? {}) as Record<string, unknown>,
    diff: (jsonVal(r.diff_json) ?? null) as RuleRevisionRow["diff"],
    actor_type: r.actor_type as RuleActorType,
    actor_id: String(r.actor_id),
    source: r.source as RuleAuditSource,
    proposal_id: (r.proposal_id as string | null) ?? null,
    ts: iso(r.ts),
  };
}

/** Newest first (rule id may be deleted; revisions outlive the rule row). */
export async function listRuleRevisions(db: Db, ruleId: string, limit = 100): Promise<RuleRevisionRow[]> {
  const rows = await db.query("SELECT * FROM rule_revisions WHERE rule_id = $1 ORDER BY id DESC LIMIT $2", [ruleId, limit]);
  return rows.map(toRevision);
}

export interface NewAuditEntry {
  org_id: string | null;
  actor_type: RuleActorType;
  actor_id: string;
  action: RuleAuditAction;
  target_type: string;
  target_id: string;
  diff: Record<string, { before: unknown; after: unknown }> | null;
  source: RuleAuditSource;
  ts: string;
}

export async function insertAuditLog(db: Db, a: NewAuditEntry): Promise<void> {
  await db.query(
    "INSERT INTO audit_log (org_id, ts, actor_type, actor_id, action, target_type, target_id, diff_json, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [a.org_id, a.ts, a.actor_type, a.actor_id, a.action, a.target_type, a.target_id, a.diff, a.source],
  );
}

export interface AuditRow {
  id: number;
  org_id: string | null;
  ts: string;
  actor_type: RuleActorType;
  actor_id: string;
  action: RuleAuditAction;
  target_type: string;
  target_id: string;
  diff: Record<string, { before: unknown; after: unknown }> | null;
  source: RuleAuditSource | null;
}

function toAudit(r: Row): AuditRow {
  return {
    id: Number(r.id),
    org_id: (r.org_id as string | null) ?? null,
    ts: iso(r.ts),
    actor_type: r.actor_type as RuleActorType,
    actor_id: String(r.actor_id),
    action: r.action as RuleAuditAction,
    target_type: String(r.target_type),
    target_id: String(r.target_id),
    diff: (jsonVal(r.diff_json) ?? null) as AuditRow["diff"],
    source: (r.source as RuleAuditSource | null) ?? null,
  };
}

export interface AuditFilter {
  /** Org scope; omit for admin/system (all orgs). Empty array matches nothing. */
  org_ids?: string[];
  target_id?: string;
  limit: number;
}

/** Org-scoped audit page, newest first (GET /v1/audit). */
export async function listAuditLog(db: Db, f: AuditFilter): Promise<AuditRow[]> {
  if (f.org_ids && f.org_ids.length === 0) return [];
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.org_ids) {
    const list = f.org_ids.map((id) => {
      params.push(id);
      return "$" + params.length;
    });
    where.push(`org_id IN (${list.join(",")})`);
  }
  if (f.target_id !== undefined) {
    params.push(f.target_id);
    where.push("target_id = $" + params.length);
  }
  params.push(f.limit);
  const rows = await db.query(
    "SELECT * FROM audit_log" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY id DESC LIMIT $" + params.length,
    params,
  );
  return rows.map(toAudit);
}
