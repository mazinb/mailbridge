import type { Ctx } from "../context.js";
import { resolveSecret } from "../config.js";
import { nowIso } from "../db.js";
import { signSvix } from "../svix.js";
import { buildReceivedPayload } from "./payload.js";
import { emitEvent } from "../events/store.js";
import { recomputeProcessing } from "../recon/processing.js";

/** Seconds before attempt n+1 (index = attempts so far). ~2 days total, then status "failed". */
export const RETRY_SCHEDULE_S = [5, 30, 300, 1800, 7200, 21600, 43200, 86400];

interface DeliveryRow { id: number; email_id: string; target: string; attempts: number }

/** Deliver every due pending webhook once. Returns the number attempted. Safe to call on a timer. */
export async function deliverDue(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = ctx.db.prepare("SELECT id, email_id, target, attempts FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT 20").all(now) as unknown as DeliveryRow[];
  for (const d of due) await attempt(ctx, d, now);
  return due.length;
}

async function attempt(ctx: Ctx, d: DeliveryRow, now: number): Promise<void> {
  const target = ctx.cfg.targets[d.target];
  let httpStatus: number | null = null;
  let error: string | null = null;
  try {
    if (!target) throw new Error("target not configured: " + d.target);
    const payload = await buildReceivedPayload(ctx, d.email_id, target);
    const secret = resolveSecret(target, ctx.env);
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "mailbridge/0.1" };
    let body: string;
    if (target.type === "ingest") {
      // Normalized shape accepted by Zoro's /api/mobile/mailbox/ingest.
      body = JSON.stringify({ emailId: d.email_id, from: payload.data.from, to: payload.data.to, cc: payload.data.cc, received_for: payload.data.received_for, subject: payload.data.subject, attachments: payload.data.attachments });
      if (secret) headers["authorization"] = "Bearer " + secret;
    } else {
      body = JSON.stringify(payload);
      const ts = Math.floor(now / 1000);
      headers["svix-id"] = d.email_id;
      headers["svix-timestamp"] = String(ts);
      if (secret) headers["svix-signature"] = signSvix({ id: d.email_id, timestamp: ts, body, secrets: secret.split(",").map((s) => s.trim()) });
    }
    const res = await ctx.fetch(target.url, { method: "POST", headers, body, signal: AbortSignal.timeout(15000) });
    httpStatus = res.status;
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  const attempts = d.attempts + 1;
  if (!error) {
    ctx.db.prepare("UPDATE deliveries SET status='ok', attempts=?, last_http_status=?, last_error=NULL, updated_at=? WHERE id=?").run(attempts, httpStatus, nowIso(), d.id);
    recomputeProcessing(ctx, d.email_id);
    return;
  }
  const delay = RETRY_SCHEDULE_S[d.attempts];
  if (delay === undefined) {
    ctx.db.prepare("UPDATE deliveries SET status='failed', attempts=?, last_http_status=?, last_error=?, updated_at=? WHERE id=?").run(attempts, httpStatus, error, nowIso(), d.id);
    ctx.log("delivery failed permanently", { emailId: d.email_id, target: d.target, error });
    await emitEvent(ctx, "delivery.failed", {
      emailId: d.email_id,
      source: "dispatch",
      data: { target: d.target, error, attempts, http_status: httpStatus },
    });
    recomputeProcessing(ctx, d.email_id);
  } else {
    ctx.db.prepare("UPDATE deliveries SET attempts=?, next_attempt_at=?, last_http_status=?, last_error=?, updated_at=? WHERE id=?").run(attempts, now + delay * 1000, httpStatus, error, nowIso(), d.id);
  }
}

/** Re-queue deliveries for an email (all targets, or one). */
export function replay(ctx: Ctx, emailId: string, target?: string): number {
  const r = ctx.db
    .prepare(`UPDATE deliveries SET status='pending', attempts=0, next_attempt_at=?, last_error=NULL, updated_at=? WHERE email_id=? ${target ? "AND target=?" : ""}`)
    .run(...([Date.now(), nowIso(), emailId, ...(target ? [target] : [])] as (string | number)[]));
  return Number(r.changes);
}
