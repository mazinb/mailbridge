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
