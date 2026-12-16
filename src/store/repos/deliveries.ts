import type { Db } from "../db/types.js";

/**
 * Pending webhook deliveries queued at ingest. `next_attempt_at` is epoch
 * milliseconds (Date.now() semantics on both adapters, per the pg schema).
 */

/** Queue one pending delivery for (email, target); the pair is unique, re-queues are no-ops. */
export async function queueDelivery(db: Db, emailId: string, target: string, nextAttemptAt: number, at: string): Promise<void> {
  await db.query(
    "INSERT INTO deliveries (email_id, target, next_attempt_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
    [emailId, target, nextAttemptAt, at, at],
  );
}

/** Targets queued for a message (used by the ingest idempotent-replay response). */
export async function deliveryTargets(db: Db, emailId: string): Promise<string[]> {
  const rows = await db.query("SELECT target FROM deliveries WHERE email_id = $1 ORDER BY id", [emailId]);
  return rows.map((r) => r.target as string);
}

/** One dispatch-work batch entry (dispatch.ts). `id`/`attempts` normalized to numbers (pg int4/int8). */
export interface DueDelivery {
  id: number;
  email_id: string;
  target: string;
  attempts: number;
}

/** Pending deliveries whose next attempt is due, oldest first (dispatch worker batch). */
export async function dueDeliveries(db: Db, now: number, limit = 20): Promise<DueDelivery[]> {
  const rows = await db.query(
    "SELECT id, email_id, target, attempts FROM deliveries WHERE status = 'pending' AND next_attempt_at <= $1 ORDER BY id LIMIT $2",
    [now, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    email_id: r.email_id as string,
    target: r.target as string,
    attempts: Number(r.attempts),
  }));
}

/** Settle one attempt as delivered. */
export async function markDeliveryOk(db: Db, id: number, attempts: number, httpStatus: number | null, at: string): Promise<void> {
  await db.query(
    "UPDATE deliveries SET status = 'ok', attempts = $1, last_http_status = $2, last_error = NULL, updated_at = $3 WHERE id = $4",
    [attempts, httpStatus, at, id],
  );
}

/** Schedule the next retry (status stays pending; `nextAttemptAt` epoch-ms). */
export async function rescheduleDelivery(
  db: Db,
  id: number,
  attempts: number,
  nextAttemptAt: number,
  httpStatus: number | null,
  error: string,
  at: string,
): Promise<void> {
  await db.query(
    "UPDATE deliveries SET attempts = $1, next_attempt_at = $2, last_http_status = $3, last_error = $4, updated_at = $5 WHERE id = $6",
    [attempts, nextAttemptAt, httpStatus, error, at, id],
  );
}

/** Settle one attempt as permanently failed (retries exhausted). */
export async function failDelivery(db: Db, id: number, attempts: number, httpStatus: number | null, error: string, at: string): Promise<void> {
  await db.query(
    "UPDATE deliveries SET status = 'failed', attempts = $1, last_http_status = $2, last_error = $3, updated_at = $4 WHERE id = $5",
    [attempts, httpStatus, error, at, id],
  );
}

/** Re-queue the deliveries of one message (all targets, or one). Returns the re-queued row count. */
export async function requeueDeliveries(db: Db, emailId: string, target: string | undefined, nextAttemptAt: number, at: string): Promise<number> {
  const rows = await db.query(
    `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = $1, last_error = NULL, updated_at = $2
     WHERE email_id = $3${target ? " AND target = $4" : ""} RETURNING id`,
    target ? [nextAttemptAt, at, emailId, target] : [nextAttemptAt, at, emailId],
  );
  return rows.length;
}

/** Per-message delivery states for processing recompute (recon/processing.ts). */
export interface DeliveryState {
  status: string;
  last_error: string | null;
}

export async function deliveryStatesForEmail(db: Db, emailId: string): Promise<DeliveryState[]> {
  const rows = await db.query("SELECT status, last_error FROM deliveries WHERE email_id = $1 ORDER BY id", [emailId]);
  return rows.map((r) => ({ status: r.status as string, last_error: (r.last_error as string | null) ?? null }));
}
