-- 0006_rule_proposals.sql (P3.5 workflow proposals): rule_proposals table plus
-- the proposal.* audit actions. Mirrors the runtime ensure in
-- src/recon/proposals-schema.ts and the SQLite DDL in src/db.ts. Every statement
-- is idempotent: IF NOT EXISTS / DROP+ADD CONSTRAINT, safe to re-run on the live db.

CREATE TABLE IF NOT EXISTS rule_proposals (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  rule_id TEXT,
  base_version INTEGER,
  source_email_id TEXT NOT NULL,
  instruction TEXT,
  input_kind TEXT NOT NULL DEFAULT 'suggest'
    CHECK (input_kind IN ('suggest', 'text', 'comment', 'voice')),
  proposed_rule_json JSONB NOT NULL,
  diff_json JSONB,
  validation_json JSONB,
  dry_run_json JSONB,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'superseded', 'failed', 'stale')),
  proposed_by_actor_type TEXT NOT NULL CHECK (proposed_by_actor_type IN ('user', 'hermes', 'system')),
  proposed_by_actor_id TEXT NOT NULL,
  decided_by_user_id TEXT,
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS rule_proposals_org_idx ON rule_proposals(org_id);
CREATE INDEX IF NOT EXISTS rule_proposals_email_idx ON rule_proposals(source_email_id);
CREATE INDEX IF NOT EXISTS rule_proposals_rule_idx ON rule_proposals(rule_id);

-- P3.5 audit actions for the proposal lifecycle (create/revise while proposing,
-- reject on the decision; approval itself lands as rule.create/rule.update with
-- source ai_proposal through the normal rule mutation path).
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_action_check;
ALTER TABLE audit_log
  ADD CONSTRAINT audit_log_action_check
  CHECK (action IN (
    'rule.create', 'rule.update', 'rule.enable', 'rule.disable', 'rule.delete',
    'proposal.create', 'proposal.revise', 'proposal.reject'
  ));
