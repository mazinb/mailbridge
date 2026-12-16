import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";
import { emitEvent } from "../events/store.js";
import { dbx } from "../store/repos/dbx.js";
import { deliveryStatesForEmail } from "../store/repos/deliveries.js";
import { ruleRunStatusesForEmail } from "../store/repos/rules.js";
import { workflowRunsForEmail } from "../store/repos/runs.js";

export type ProcessingStatus = "pending" | "processed" | "error" | "unprocessed" | "skipped";

/**
 * Recompute the inbound.processing_status of one message from its workflow runs
 * (joined via events.email_id) and its deliveries:
 *   ignored/quarantined            -> skipped
 *   any failed run / dead delivery -> error   (+ first error text)
 *   any pending delivery           -> pending
 *   any ok run / ok delivery       -> processed
 *   nothing matched at all         -> unprocessed
 * Idempotent and cheap: safe to call from every lifecycle hook (end of ingest,
 * after each workflow_runs insert, when a delivery settles). This is the SINGLE
 * writer of inbound.processing_status/processing_error/processed_at — later
 * features (T12 rules engine) must call it, never duplicate the logic. All
 * reads/writes go through the async handle (dbx; recon P6).
 */
export async function recomputeProcessing(ctx: Ctx, emailId: string): Promise<void> {
  const db = dbx(ctx);
  const row = (await db.one("SELECT status FROM inbound WHERE id = $1", [emailId])) as { status: string } | undefined;
  if (!row) return;

  if (row.status === "ignored" || row.status === "quarantined") {
    await setProcessing(ctx, emailId, "skipped");
    return;
  }

  const wfRuns = await workflowRunsForEmail(db, emailId);
  const deliveries = await deliveryStatesForEmail(db, emailId);

  // Per-user rule runs (T12). Table may not exist yet on a fresh DB.
  let ruleRuns: { status: string; detail: string | null }[] = [];
  try {
    ruleRuns = await ruleRunStatusesForEmail(db, emailId);
  } catch {
    ruleRuns = [];
  }
  for (const r of ruleRuns) wfRuns.push({ status: r.status === "error" ? "failed" : "ok", error: r.status === "error" ? r.detail : null });

  const wfFailed = wfRuns.find((r) => r.status === "failed");
  const deliveryFailed = deliveries.find((r) => r.status === "failed");
  if (wfFailed || deliveryFailed) {
    await setProcessing(ctx, emailId, "error", wfFailed?.error ?? deliveryFailed?.last_error ?? null);
    return;
  }
  if (deliveries.some((r) => r.status === "pending")) {
    await setProcessing(ctx, emailId, "pending");
    return;
  }
  const ran = wfRuns.some((r) => r.status === "ok") || deliveries.some((r) => r.status === "ok");
  if (ran) {
    await setProcessing(ctx, emailId, "processed", null, nowIso());
    return;
  }
  await setProcessing(ctx, emailId, "unprocessed");
}

async function setProcessing(ctx: Ctx, emailId: string, status: ProcessingStatus, error: string | null = null, processedAt: string | null = null): Promise<void> {
  const db = dbx(ctx);
  const prevRow = (await db.one("SELECT processing_status FROM inbound WHERE id = $1", [emailId])) as { processing_status: string | null } | undefined;
  await db.query(
    "UPDATE inbound SET processing_status = $1, processing_error = $2, processed_at = COALESCE($3, processed_at) WHERE id = $4",
    [status, error, processedAt, emailId],
  );
  // T13 lifecycle events, emitted exactly on transition out of the previous
  // status: the single processing writer is also the single emit point, so
  // idempotent recomputes never re-announce (and never spam the webhook fan-out).
  if (!prevRow || prevRow.processing_status === status) return;
  if (status === "processed") await emitEvent(ctx, "message.processed", { emailId, source: "processing" });
  else if (status === "error") await emitEvent(ctx, "message.error", { emailId, source: "processing", data: { error: error ?? null } });
}
