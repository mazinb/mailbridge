import type { Db } from "../db/types.js";

/**
 * workflow_runs repository (recon P6): the audit trail of every workflow action
 * run, written by the engine and read by GET /v1/workflow-runs and the
 * processing recompute (joined to events via event_id -> events.email_id).
 *
 * Dialect notes (mirror repos/events.ts): SQL is $1..$n; `ts` is ISO text on
 * sqlite and TIMESTAMPTZ on pg — pg Dates are normalized to `toISOString()` at
 * the read site; ids are INTEGER (sqlite rowid) / BIGINT identity (pg) and are
 * normalized to numbers.
 */

export interface NewWorkflowRun {
  workflow: string;
  event_id: string | null;
  event_type: string;
  action: string | null;
  status: string; // 'ok' | 'failed' | 'dry-run'
  attempts: number;
  error: string | null;
  ts: string;
}

/** Append one action run. */
export async function insertWorkflowRun(db: Db, r: NewWorkflowRun): Promise<void> {
  await db.query(
    "INSERT INTO workflow_runs (workflow, event_id, event_type, action, status, attempts, error, ts) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [r.workflow, r.event_id, r.event_type, r.action, r.status, r.attempts, r.error, r.ts],
  );
}

export interface WorkflowRunRow {
  id: number;
  workflow: string;
  event_id: string | null;
  event_type: string;
  action: string | null;
  status: string;
  attempts: number;
  error: string | null;
  ts: string;
}

/** Newest-first page of runs, optionally filtered by workflow (GET /v1/workflow-runs). */
export async function listWorkflowRuns(db: Db, workflow: string | undefined, limit: number): Promise<WorkflowRunRow[]> {
  const rows = await db.query(
    `SELECT id, workflow, event_id, event_type, action, status, attempts, error, ts FROM workflow_runs ${
      workflow ? "WHERE workflow = $1" : ""
    } ORDER BY id DESC LIMIT $${workflow ? 2 : 1}`,
    workflow ? [workflow, limit] : [limit],
  );
  return rows.map(normalizeRun);
}

/** Run states of one message's events, oldest first (processing recompute). */
export async function workflowRunsForEmail(db: Db, emailId: string): Promise<{ status: string; error: string | null }[]> {
  const rows = await db.query(
    "SELECT w.status AS status, w.error AS error FROM workflow_runs w JOIN events e ON e.id = w.event_id WHERE e.email_id = $1 ORDER BY w.id",
    [emailId],
  );
  return rows.map((r) => ({ status: r.status as string, error: (r.error as string | null) ?? null }));
}

/** Normalize a driver row: id/attempts numbers, ts ISO on both stores. */
function normalizeRun(r: Record<string, unknown>): WorkflowRunRow {
  return {
    id: Number(r.id),
    workflow: r.workflow as string,
    event_id: (r.event_id as string | null) ?? null,
    event_type: r.event_type as string,
    action: (r.action as string | null) ?? null,
    status: r.status as string,
    attempts: Number(r.attempts),
    error: (r.error as string | null) ?? null,
    ts: r.ts instanceof Date ? r.ts.toISOString() : (r.ts as string),
  };
}
