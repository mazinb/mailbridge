import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";

export type ProcessingStatus = "pending" | "processed" | "error" | "unprocessed" | "skipped";

interface WfRunRow { status: string; error: string | null }
interface DeliveryStateRow { status: string; last_error: string | null }

/**
 * Recompute the inbound.processing_status of one message from its workflow runs
 * (joined via events.email_id) and its deliveries:
 *   ignored/quarantined            -> skipped
 *   any failed run / dead delivery -> error   (+ first error text)
 *   any pending delivery           -> pending
 *   any ok run / ok delivery       -> processed
 *   nothing matched at all         -> unprocessed
 * Idempotent and cheap: safe to call from every lifecycle hook (end of ingest,
 * after each workflow_runs insert, when a delivery settles).
 */
export function recomputeProcessing(ctx: Ctx, emailId: string): void {
  const row = ctx.db.prepare("SELECT status FROM inbound WHERE id = ?").get(emailId) as { status: string } | undefined;
  if (!row) return;

  if (row.status === "ignored" || row.status === "quarantined") {
    setProcessing(ctx, emailId, "skipped");
    return;
  }

  const wfRuns = ctx.db
    .prepare(
      "SELECT w.status AS status, w.error AS error FROM workflow_runs w JOIN events e ON e.id = w.event_id WHERE e.email_id = ? ORDER BY w.id",
    )
    .all(emailId) as unknown as WfRunRow[];
  const deliveries = ctx.db
    .prepare("SELECT status, last_error FROM deliveries WHERE email_id = ? ORDER BY id")
    .all(emailId) as unknown as DeliveryStateRow[];

  // Per-user rule runs (T12). Table may not exist yet on a fresh DB.
  let ruleRuns: { status: string; detail: string | null }[] = [];
  try {
    ruleRuns = ctx.db.prepare("SELECT status, detail FROM rule_runs WHERE email_id = ?").all(emailId) as { status: string; detail: string | null }[];
  } catch {
    ruleRuns = [];
  }
  for (const r of ruleRuns) wfRuns.push({ status: r.status === "error" ? "failed" : "ok", error: r.status === "error" ? r.detail : null });

  const wfFailed = wfRuns.find((r) => r.status === "failed");
  const deliveryFailed = deliveries.find((r) => r.status === "failed");
  if (wfFailed || deliveryFailed) {
    setProcessing(ctx, emailId, "error", wfFailed?.error ?? deliveryFailed?.last_error ?? null);
    return;
  }
  if (deliveries.some((r) => r.status === "pending")) {
    setProcessing(ctx, emailId, "pending");
    return;
  }
  const ran = wfRuns.some((r) => r.status === "ok") || deliveries.some((r) => r.status === "ok");
  if (ran) {
    setProcessing(ctx, emailId, "processed", null, nowIso());
    return;
  }
  setProcessing(ctx, emailId, "unprocessed");
}

function setProcessing(ctx: Ctx, emailId: string, status: ProcessingStatus, error: string | null = null, processedAt: string | null = null): void {
  ctx.db
    .prepare("UPDATE inbound SET processing_status = ?, processing_error = ?, processed_at = COALESCE(?, processed_at) WHERE id = ?")
    .run(status, error, processedAt, emailId);
}
