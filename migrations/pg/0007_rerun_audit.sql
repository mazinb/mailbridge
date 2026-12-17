-- 0007_rerun_audit.sql (P3.6 re-run rules): the message.rerun_rules audit action
-- plus the ui/ios audit sources. Mirrors the runtime ensure in src/db.ts
-- (migrateRerunAudit, sqlite guarded rebuild) and 0005/0006. Every statement is
-- idempotent DROP+ADD, safe to re-run on the live db.

ALTER TABLE rule_revisions DROP CONSTRAINT IF EXISTS rule_revisions_source_check;
ALTER TABLE rule_revisions
  ADD CONSTRAINT rule_revisions_source_check
  CHECK (source IN ('form', 'api', 'toggle', 'canvas', 'ai_proposal', 'ui', 'ios', 'system'));

ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_source_check;
ALTER TABLE audit_log
  ADD CONSTRAINT audit_log_source_check
  CHECK (source IN ('form', 'api', 'toggle', 'canvas', 'ai_proposal', 'ui', 'ios', 'system'));

ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_action_check;
ALTER TABLE audit_log
  ADD CONSTRAINT audit_log_action_check
  CHECK (action IN (
    'rule.create', 'rule.update', 'rule.enable', 'rule.disable', 'rule.delete',
    'proposal.create', 'proposal.revise', 'proposal.reject', 'message.rerun_rules'
  ));
