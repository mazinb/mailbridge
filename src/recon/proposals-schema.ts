import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";

/**
 * P3.5 rule proposals store, created idempotently on first use through the async
 * data layer — same pattern as rules-schema.ts. Postgres migration
 * migrations/pg/0006_rule_proposals.sql mirrors this for the pg runner; the pg
 * branch below re-asserts table and CHECK enums so the runtime path is safe even
 * when it runs before the migration (all statements IF NOT EXISTS / DROP+ADD).
 */
const SQLITE_DDL = [
  `CREATE TABLE IF NOT EXISTS rule_proposals (
    id TEXT PRIMARY KEY, org_id TEXT, rule_id TEXT, base_version INTEGER,
    source_email_id TEXT NOT NULL, instruction TEXT,
    input_kind TEXT NOT NULL DEFAULT 'suggest' CHECK (input_kind IN ('suggest','text','comment','voice')),
    proposed_rule_json TEXT NOT NULL, diff_json TEXT, validation_json TEXT, dry_run_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded','failed','stale')),
    proposed_by_actor_type TEXT NOT NULL CHECK (proposed_by_actor_type IN ('user','hermes','system')),
    proposed_by_actor_id TEXT NOT NULL,
    decided_by_user_id TEXT, decision_note TEXT,
    created_at TEXT NOT NULL, decided_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS rule_proposals_org_idx ON rule_proposals(org_id)`,
  `CREATE INDEX IF NOT EXISTS rule_proposals_email_idx ON rule_proposals(source_email_id)`,
  `CREATE INDEX IF NOT EXISTS rule_proposals_rule_idx ON rule_proposals(rule_id)`,
];

/** pg-only: mirror of 0006's constraint widening (idempotent DROP+ADD). */
const PG_AUDIT_ACTIONS_DDL = `
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_action_check;
ALTER TABLE audit_log
  ADD CONSTRAINT audit_log_action_check
  CHECK (action IN (
    'rule.create', 'rule.update', 'rule.enable', 'rule.disable', 'rule.delete',
    'proposal.create', 'proposal.revise', 'proposal.reject'
  ));
`;

const done = new WeakSet<object>();

export async function ensureProposalsSchema(ctx: Ctx): Promise<void> {
  if (done.has(ctx.db)) return;
  const db = dbx(ctx);
  // The DDL is dialect-neutral (TEXT pk, no autoincrement), so the same
  // statements serve sqlite here and pg defense-in-depth before 0006 lands.
  for (const stmt of SQLITE_DDL) await db.exec(stmt);
  if (db.flavor === "postgres") await db.exec(PG_AUDIT_ACTIONS_DDL);
  done.add(ctx.db);
}
