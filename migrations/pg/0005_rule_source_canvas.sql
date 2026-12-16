-- 0005_rule_source_canvas.sql (P3 workflow canvas editor): admit source 'canvas'
-- in rule_revisions / audit_log. Idempotent: DROP IF EXISTS + ADD; re-running
-- recreates the same constraint.
ALTER TABLE rule_revisions DROP CONSTRAINT IF EXISTS rule_revisions_source_check;
ALTER TABLE rule_revisions
  ADD CONSTRAINT rule_revisions_source_check
  CHECK (source IN ('form', 'api', 'toggle', 'canvas', 'ai_proposal', 'system'));

ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_source_check;
ALTER TABLE audit_log
  ADD CONSTRAINT audit_log_source_check
  CHECK (source IN ('form', 'api', 'toggle', 'canvas', 'ai_proposal', 'system'));
