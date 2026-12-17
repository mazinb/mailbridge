import type { Db, Row } from "../db/types.js";

/**
 * P3.5 rule-proposal store: CRUD over rule_proposals only — every rule write
 * still happens through the recon/rules.ts service (createRule/updateRule), and
 * audits through repos/revisions. Nothing here updates or deletes rows except
 * the explicit status transitions.
 *
 * Dialect notes (mirror repos/revisions.ts): proposed_rule_json/diff_json/
 * validation_json/dry_run_json are JSONB on pg and TEXT on sqlite — writes bind
 * raw objects, reads normalize strings/parsed-JSONB to objects.
 */

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

function jsonVal(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

export type ProposalStatus = "pending" | "approved" | "rejected" | "superseded" | "failed" | "stale";
export type ProposalInputKind = "suggest" | "text" | "comment" | "voice";

export interface NewProposal {
  id: string;
  org_id: string | null;
  rule_id: string | null;
  base_version: number | null;
  source_email_id: string;
  instruction: string | null;
  input_kind: ProposalInputKind;
  proposed_rule: Record<string, unknown>;
  diff: Record<string, { before: unknown; after: unknown }> | null;
  validation: Record<string, unknown>;
  dry_run: Record<string, unknown>;
  proposed_by_actor_type: "user" | "hermes" | "system";
  proposed_by_actor_id: string;
  created_at: string;
}

export interface ProposalRow {
  id: string;
  org_id: string | null;
  rule_id: string | null;
  base_version: number | null;
  source_email_id: string;
  instruction: string | null;
  input_kind: ProposalInputKind;
  proposed_rule: Record<string, unknown>;
  diff: Record<string, { before: unknown; after: unknown }> | null;
  validation: Record<string, unknown>;
  dry_run: Record<string, unknown>;
  status: ProposalStatus;
  proposed_by_actor_type: string;
  proposed_by_actor_id: string;
  decided_by_user_id: string | null;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
}

function toProposal(r: Row): ProposalRow {
  return {
    id: String(r.id),
    org_id: (r.org_id as string | null) ?? null,
    rule_id: (r.rule_id as string | null) ?? null,
    base_version: r.base_version == null ? null : Number(r.base_version),
    source_email_id: String(r.source_email_id),
    instruction: (r.instruction as string | null) ?? null,
    input_kind: r.input_kind as ProposalInputKind,
    proposed_rule: (jsonVal(r.proposed_rule_json) ?? {}) as Record<string, unknown>,
    diff: (jsonVal(r.diff_json) ?? null) as ProposalRow["diff"],
    validation: (jsonVal(r.validation_json) ?? {}) as Record<string, unknown>,
    dry_run: (jsonVal(r.dry_run_json) ?? {}) as Record<string, unknown>,
    status: r.status as ProposalStatus,
    proposed_by_actor_type: String(r.proposed_by_actor_type),
    proposed_by_actor_id: String(r.proposed_by_actor_id),
    decided_by_user_id: (r.decided_by_user_id as string | null) ?? null,
    decision_note: (r.decision_note as string | null) ?? null,
    created_at: iso(r.created_at),
    decided_at: r.decided_at == null ? null : iso(r.decided_at),
  };
}

export async function insertProposal(db: Db, p: NewProposal): Promise<void> {
  await db.query(
    `INSERT INTO rule_proposals
       (id, org_id, rule_id, base_version, source_email_id, instruction, input_kind,
        proposed_rule_json, diff_json, validation_json, dry_run_json, status,
        proposed_by_actor_type, proposed_by_actor_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12,$13,$14)`,
    [
      p.id,
      p.org_id,
      p.rule_id,
      p.base_version,
      p.source_email_id,
      p.instruction,
      p.input_kind,
      p.proposed_rule,
      p.diff,
      p.validation,
      p.dry_run,
      p.proposed_by_actor_type,
      p.proposed_by_actor_id,
      p.created_at,
    ],
  );
}

export async function getProposalById(db: Db, id: string): Promise<ProposalRow | undefined> {
  const r = await db.one("SELECT * FROM rule_proposals WHERE id = $1", [id]);
  return r ? toProposal(r) : undefined;
}

/** Newest first. */
export async function listProposalsForEmail(db: Db, emailId: string, limit = 20): Promise<ProposalRow[]> {
  const rows = await db.query("SELECT * FROM rule_proposals WHERE source_email_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2", [
    emailId,
    limit,
  ]);
  return rows.map(toProposal);
}

/** Mark every pending proposal stale-except-the-given one (supersede on revise). */
export async function supersedeProposal(db: Db, id: string, at: string): Promise<void> {
  await db.query("UPDATE rule_proposals SET status = $1, decided_at = $2 WHERE id = $3 AND status = 'pending'", ["superseded", at, id]);
}

export interface ProposalDecision {
  status: "approved" | "rejected" | "stale" | "failed";
  decided_by_user_id: string | null;
  decision_note?: string | null;
  decided_at: string;
}

export async function decideProposal(db: Db, id: string, d: ProposalDecision): Promise<void> {
  await db.query(
    // note: sqlite adapter requires placeholders in ascending text order
    "UPDATE rule_proposals SET status = $1, decided_by_user_id = $2, decision_note = $3, decided_at = $4 WHERE id = $5",
    [d.status, d.decided_by_user_id, d.decision_note ?? null, d.decided_at, id],
  );
}